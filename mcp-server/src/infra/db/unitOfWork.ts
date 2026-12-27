/**
 * The transaction seam: `unitOfWork.run`.
 *
 * CONTRACT
 *   1. check out ONE client from `options.pool` (default: the process pool `db`); BEGIN (a plain
 *      BEGIN, unless `options.isolation` names a level: then `BEGIN ISOLATION LEVEL <level>`);
 *   2. call `fn` with a handle — a {@link Queryable} bound to THAT client, plus `attempt`.
 *      `fn` returns `{ result, event }`: a bare value is a compile error;
 *   3. append `event` to op_events as the LAST statement, through the unit's own client
 *      (opEventsRepo.append: validation, the commit-order advisory lock, one INSERT), then
 *      COMMIT and resolve with `result`. When `fn` throws, ROLLBACK and rethrow the callback's
 *      OWN error, unchanged;
 *   2a. BEFORE a client is checked out (so before BEGIN), `spec.opId` must be declared in
 *      config/opEventPolicy.ts; an undeclared op id rejects and touches the pool not at all. The
 *      declared policy decides what a missing event means: a 'meaningful-change' op's callback may
 *      return `event: null` (no op_events row, no commit-order lock; the unit COMMITs); an 'always'
 *      op returning `event: null` is an append failure, rolling the unit back;
 *   3a. `mode: 'shadow'` — the append runs inside `attempt` (a savepoint). An append failure,
 *      validation or database, is COUNTED and LOGGED (opId + error class, never data) and the
 *      write still commits. `mode: 'strict'` — no savepoint: an append failure rolls the whole
 *      unit back and `run` rejects with that error. `mode` is REQUIRED, with no default:
 *      nothing reaches strict unless a caller chooses it. `attempt` never appends;
 *   4. release the client on EVERY path. When BEGIN, COMMIT or ROLLBACK itself fails the
 *      connection's state is unknown, so the client is released WITH the error, which makes
 *      `pg` destroy it rather than return it to the pool.
 *
 * While `fn` runs, an AsyncLocalStorage scope is open (poolScopeGuard.ts): any use of the
 * process pool from inside it is counted, or refused with MANDREL_UOW_POOL_GUARD=throw.
 *
 * `attempt(name, fn2)` runs `fn2` inside a SAVEPOINT. SAVEPOINT takes no parameter, so the
 * name is validated against {@link SAVEPOINT_NAME_PATTERN} and an invalid name throws before
 * any SQL is sent.
 *
 * Prior art with the same shape: `withAnnSearchTransaction` in annSearch.ts.
 */
import type { Pool, PoolClient, QueryConfig, QueryResult, QueryResultRow } from 'pg';
import { db } from '../../config/database.js';
import { logger } from '../../utils/logger.js';
import { runInUnitOfWorkScope } from './poolScopeGuard.js';
import { append as appendOpEvent } from '../../repos/opEventsRepo.js';
import { opEventPolicyOf, type OpEventPolicy } from '../../config/opEventPolicy.js';
import {
  OP_EVENT_SCHEMA_VERSION,
  type OpEventEffect,
  type OpEventOutcome,
  type OpEventTargetType,
} from '@mandrel/contracts';

/** The structural `{ query }` that both the process pool `db` and a pg PoolClient satisfy. */
export interface Queryable {
  query<R extends QueryResultRow = any>(queryTextOrConfig: string | QueryConfig, values?: any[]): Promise<QueryResult<R>>;
}

/** A plain SQL identifier, within Postgres's 63-byte limit. */
export const SAVEPOINT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export type AttemptResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** What the callback of `run` receives: the unit's connection, plus savepoint attempts. */
export interface UnitOfWorkHandle extends Queryable {
  /**
   * Run `fn2` inside SAVEPOINT `name`. RELEASE SAVEPOINT on success; ROLLBACK TO SAVEPOINT on
   * failure. Returns `{ ok: true, value }` or `{ ok: false, error }`; a failure inside `fn2`
   * never throws. An invalid `name` throws before any SQL is sent.
   */
  attempt<T>(name: string, fn2: (handle: UnitOfWorkHandle) => Promise<T>): Promise<AttemptResult<T>>;
}

/** Savepoint `run` opens around a shadow-mode append. */
const SHADOW_APPEND_SAVEPOINT = 'op_event_append';

/** `shadow`: an append failure is counted and the write commits. `strict`: it rolls the unit back. */
export type UnitOfWorkMode = 'shadow' | 'strict';

/**
 * Who did it. A structural type with REQUIRED keys (each a string or null); punch 13 fills it from
 * CallContext, which does not exist yet.
 */
export interface UnitOfWorkWho {
  principalId: string | null;
  delegatedBy: string | null;
  credentialKind: string | null;
  credentialId: string | null;
  actor: string | null;
  connectionKey: string | null;
  sessionId: string | null;
  requestId: string | null;
  entry: string | null;
}

/** What the unit of work is: the op, its effect, how a failed append is treated, and who did it. */
export interface UnitOfWorkSpec {
  opId: string;
  effect: OpEventEffect;
  mode: UnitOfWorkMode;
  who: UnitOfWorkWho;
}

/** The event the callback returns. `data` is ids and short labels only — never content. */
export interface UnitOfWorkEvent {
  targetType: OpEventTargetType | null;
  targetId: string | null;
  projectId: string | null;
  data: Record<string, string | number | boolean | null>;
  /** Defaults to 'ok'. */
  outcome?: OpEventOutcome;
}

/** What the callback of `run` returns. */
export interface UnitOfWorkOutcome<T> {
  result: T;
  /** null = nothing user-meaningful changed; accepted only for a 'meaningful-change' op. */
  event: UnitOfWorkEvent | null;
}

/** The transaction isolation levels `run` can open a unit at. */
export const UNIT_ISOLATION_LEVELS = ['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'] as const;
export type UnitIsolationLevel = (typeof UNIT_ISOLATION_LEVELS)[number];

export interface UnitOfWorkOptions {
  /** Pool to check the client out of. Defaults to the process pool `db`; injectable for tests. */
  pool?: Pick<Pool, 'connect'>;
  /** Isolation level of the unit's BEGIN. Absent = a plain `BEGIN` (the server default). */
  isolation?: UnitIsolationLevel;
}

/** The statement that opens a unit: validated against the allow-list, since a level cannot be a parameter. */
function beginStatement(isolation: UnitIsolationLevel | undefined): string {
  if (isolation === undefined) return 'BEGIN';
  if (!UNIT_ISOLATION_LEVELS.includes(isolation)) {
    throw new Error(`unitOfWork.run: unknown isolation level ${JSON.stringify(isolation)}`);
  }
  return `BEGIN ISOLATION LEVEL ${isolation}`;
}

let appendFailureCount = 0;

/** How many op_events appends failed in SHADOW mode (and were swallowed) since process start. */
export function opEventAppendFailureCount(): number {
  return appendFailureCount;
}

const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

export function assertValidSavepointName(name: unknown): string {
  if (typeof name !== 'string' || !SAVEPOINT_NAME_PATTERN.test(name)) {
    throw new Error(`savepoint name must match ${SAVEPOINT_NAME_PATTERN}; got ${JSON.stringify(name)}`);
  }
  return name;
}

function makeHandle(client: PoolClient, isOpen: () => boolean): UnitOfWorkHandle {
  const handle: UnitOfWorkHandle = {
    query: ((...args: unknown[]) => {
      if (!isOpen()) {
        return Promise.reject(new Error('unit-of-work handle used after the unit of work finished'));
      }
      return (client.query as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as Queryable['query'],
    async attempt<T>(name: string, fn2: (h: UnitOfWorkHandle) => Promise<T>): Promise<AttemptResult<T>> {
      assertValidSavepointName(name);
      await handle.query(`SAVEPOINT ${name}`);
      let value: T;
      try {
        value = await fn2(handle);
      } catch (error) {
        // If this fails the transaction is unusable: that is an infrastructure fault, not a
        // failure inside fn2, so it propagates and `run` rolls back / destroys the client.
        await handle.query(`ROLLBACK TO SAVEPOINT ${name}`);
        return { ok: false, error };
      }
      await handle.query(`RELEASE SAVEPOINT ${name}`);
      return { ok: true, value };
    },
  };
  return handle;
}

/**
 * Append the callback's event as the unit's last statement. Everything up to the INSERT that can
 * go wrong (a callback that returned no event, validation, the database) is a failure of the append.
 */
async function appendEvent<T>(
  spec: UnitOfWorkSpec,
  policy: OpEventPolicy,
  handle: UnitOfWorkHandle,
  out: UnitOfWorkOutcome<T>
): Promise<void> {
  if (out.event === null || out.event === undefined) {
    // 'meaningful-change': nothing to record — no INSERT and no advisory lock. 'always': a failure
    // of the append, in either mode (there is no event to attempt inside a savepoint).
    if (policy === 'meaningful-change') return;
    throw new Error(`op_events: op '${spec.opId}' is declared 'always' but its callback returned no event`);
  }
  const { targetType, targetId, projectId, data, outcome, ...unknownKeys } = out.event;
  const { who } = spec;
  const row = {
    ...unknownKeys, // anything beyond the declared keys reaches the strict schema, which refuses it
    op_id: spec.opId,
    effect: spec.effect,
    outcome: outcome ?? 'ok',
    project_id: projectId,
    target_type: targetType,
    target_id: targetId,
    principal_id: who.principalId,
    delegated_by: who.delegatedBy,
    credential_kind: who.credentialKind,
    credential_id: who.credentialId,
    actor: who.actor,
    connection_key: who.connectionKey,
    session_id: who.sessionId,
    request_id: who.requestId,
    entry: who.entry,
    data,
    schema_version: OP_EVENT_SCHEMA_VERSION,
  };
  if (spec.mode === 'strict') {
    await appendOpEvent(handle, row);
    return;
  }
  const attempted = await handle.attempt(SHADOW_APPEND_SAVEPOINT, (h) => appendOpEvent(h, row));
  if (!attempted.ok) {
    appendFailureCount += 1;
    // Never log the event's data: ids, who and when only.
    logger.warn('⚠️  op_events append failed in shadow mode; the write still commits', {
      metadata: { opId: spec.opId, errorClass: errorClassOf(attempted.error) },
    });
  }
}

const errorClassOf = (e: unknown): string => (e instanceof Error ? e.constructor.name : typeof e);

/** Run `fn` in one transaction on one client. See the module doc for the contract. */
export async function run<T>(
  spec: UnitOfWorkSpec,
  fn: (handle: UnitOfWorkHandle) => Promise<UnitOfWorkOutcome<T>>,
  options: UnitOfWorkOptions = {}
): Promise<T> {
  // Refuse an undeclared op before any connection is taken, so before BEGIN.
  const policy = opEventPolicyOf(spec.opId);
  if (policy === undefined) {
    throw new Error(`unitOfWork.run: op '${spec.opId}' has no entry in the op_events policy registry (config/opEventPolicy.ts)`);
  }
  const begin = beginStatement(options.isolation); // an unknown level rejects before a client is taken
  const pool = options.pool ?? db;
  const client = await pool.connect();
  // Set when the connection's state is unknown; the client is then destroyed on release.
  let broken: Error | undefined;
  let open = false;
  try {
    try {
      await client.query(begin);
    } catch (beginErr) {
      broken = asError(beginErr);
      throw beginErr;
    }
    open = true;
    const handle = makeHandle(client, () => open);
    let result: T;
    try {
      result = await runInUnitOfWorkScope(async () => {
        const out = await fn(handle);
        // No event: allowed only for a 'meaningful-change' op; for an 'always' op it is an append failure.
        await appendEvent(spec, policy, handle, out);
        return out.result;
      });
    } catch (err) {
      open = false;
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        broken = asError(rollbackErr);
        logger.warn('⚠️  ROLLBACK failed after a unit-of-work error; destroying the connection', {
          metadata: { err: broken.message },
        });
      }
      throw err;
    }
    open = false;
    try {
      await client.query('COMMIT');
    } catch (commitErr) {
      broken = asError(commitErr);
      throw commitErr;
    }
    return result;
  } finally {
    client.release(broken);
  }
}

export const unitOfWork = { run };
