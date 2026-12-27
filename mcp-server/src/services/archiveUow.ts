/**
 * archiveUow — runs the soft-delete / restore UPDATE of a context, a decision or a task and its op_events
 * row as one unit of work, for the six ops context_delete, context_restore, decision_delete,
 * decision_restore, task_delete and task_restore (mirrors taskUpdateUow).
 *
 * The handler does all preparation before a unit opens (the claim probe, the session lookup) and every
 * follow-up after it ends (the not-found / already-archived / claim-fenced classification and its audit row,
 * the force-override audit), so nothing slow runs while the connection is held and an audit row written for a
 * refusal is never inside a unit that rolled back.
 *
 * Inside `unitOfWork.run` there is exactly the UPDATE and the op_events append, which `run` performs as the
 * LAST statement. The unit is strict: an append failure rolls `archived_at` back and the call rejects. An
 * UPDATE that matched no row (not found, already archived, not archived, claim-fenced) changed nothing, so it
 * appends no event: the unit rolls back and the call resolves with `undefined`, and the handler classifies
 * the refusal exactly as before.
 *
 * With no CallContext the call cannot name who did it: it is counted and runs on the process pool, as before.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import { archiveContextRows } from '../repos/contextsRepo.js';
import type { CallContext } from '../identity/callContext.js';

/** What each op does: which kind of record it targets, and the `data.archived` value of its event. */
export const ARCHIVE_OPS = Object.freeze({
  context_delete: { targetType: 'context', archived: true },
  context_restore: { targetType: 'context', archived: false },
  decision_delete: { targetType: 'decision', archived: true },
  decision_restore: { targetType: 'decision', archived: false },
  task_delete: { targetType: 'task', archived: true },
  task_restore: { targetType: 'task', archived: false },
} as const);

export type ArchiveOpId = keyof typeof ARCHIVE_OPS;

/** The call of an archive / restore that runs on the unit of work. */
export interface ArchiveCall {
  call: CallContext;
  /** The connection the session lookup is scoped to, when the route has one. */
  connectionId?: string;
}

const withoutCall: Record<string, number> = Object.fromEntries(Object.keys(ARCHIVE_OPS).map((k) => [k, 0]));

/** How many calls of `opId` arrived with no CallContext and took the pre-unit-of-work path since process start. */
export function archiveWithoutCallCount(opId: ArchiveOpId): number {
  return withoutCall[opId] ?? 0;
}

/** Thrown inside the unit when the UPDATE matched no row: nothing changed, so no event is owed. */
class ArchiveWroteNothing extends Error {
  constructor() {
    super('archive/restore matched no row');
  }
}

/**
 * Run `write` (the UPDATE ... RETURNING, which resolves the row it changed or `undefined`) and its op_events
 * row in one strict transaction when `archiveCall` is present; on the pool, counted, when it is not.
 * Resolves `undefined` when no row was changed, with nothing written.
 */
export async function runArchiveWrite<R extends { id: string }>(
  opId: ArchiveOpId,
  pool: Pool,
  projectId: string,
  archiveCall: ArchiveCall | undefined,
  write: (q: Queryable) => Promise<R | undefined>,
): Promise<R | undefined> {
  if (!archiveCall) {
    withoutCall[opId] = (withoutCall[opId] ?? 0) + 1;
    return write(pool);
  }
  const { call, connectionId } = archiveCall;
  // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
  const { SessionTracker } = await import('./session/SessionTracker.js');
  const sessionId = await SessionTracker.getActiveSession(connectionId, { actor: call.actor });
  const spec = ARCHIVE_OPS[opId];
  try {
    return await runUnitOfWork(
      { opId, effect: 'write', mode: 'strict', who: whoFromCall(call, sessionId) },
      async (handle) => {
        const row = await write(handle);
        if (!row) throw new ArchiveWroteNothing();
        return {
          result: row,
          // Ids and one boolean — never a title, content, tag or metadata value.
          event: { targetType: spec.targetType, targetId: row.id, projectId, data: { archived: spec.archived } },
        };
      },
      { pool },
    );
  } catch (error) {
    if (error instanceof ArchiveWroteNothing) return undefined;
    throw error;
  }
}

/** The op id of the bulk context archive (kept out of ARCHIVE_OPS: its event names a set, not one row). */
const BULK_ARCHIVE_OP_ID = 'context_bulk_delete';
let bulkWithoutCall = 0;

/** How many context_bulk_delete calls arrived with no CallContext and took the pre-unit-of-work path since process start. */
export function bulkArchiveWithoutCallCount(): number {
  return bulkWithoutCall;
}

/**
 * Run the bulk archive UPDATE (archiveContextRows: resolves the ids it flipped) and its ONE op_events row in one strict
 * transaction. The event names the project and the number archived (`targetId` is null: it is about a
 * set). An UPDATE that flipped nothing appends no event: the unit rolls back and the call resolves [].
 * With no CallContext it runs on the pool, counted, as the single archive does.
 */
export async function runBulkContextArchive(
  pool: Pool,
  contextIds: string[],
  projectId: string,
  archiveCall: ArchiveCall | undefined,
): Promise<string[]> {
  const write = (q: Queryable) => archiveContextRows(q, contextIds, projectId);
  if (!archiveCall) {
    bulkWithoutCall += 1;
    return write(pool);
  }
  const { call, connectionId } = archiveCall;
  const { SessionTracker } = await import('./session/SessionTracker.js');
  const sessionId = await SessionTracker.getActiveSession(connectionId, { actor: call.actor });
  try {
    return await runUnitOfWork(
      { opId: BULK_ARCHIVE_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, sessionId) },
      async (handle) => {
        const ids = await write(handle);
        if (ids.length === 0) throw new ArchiveWroteNothing();
        return {
          result: ids,
          // Ids and numbers only — never a title, content, tag or metadata value.
          event: { targetType: 'context', targetId: null, projectId, data: { archived: true, count: ids.length } },
        };
      },
      { pool },
    );
  } catch (error) {
    if (error instanceof ArchiveWroteNothing) return [];
    throw error;
  }
}

/** The slice of a route's context the archive ops read. */
export interface ArchiveRouteContext {
  call?: CallContext;
  connectionId?: string;
}

/** The archive call of a route: present only when the route context carries a CallContext. */
export function archiveCallOf(context: ArchiveRouteContext | undefined): ArchiveCall | undefined {
  return context?.call ? { call: context.call, connectionId: context.connectionId } : undefined;
}
