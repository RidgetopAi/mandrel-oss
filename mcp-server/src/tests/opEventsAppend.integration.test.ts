/**
 * W3.2 punch 6 — opEventsRepo.append under the commit-order lock, and the rule "one unit of work,
 * exactly one event, last" in shadow and strict mode, against the RUN database (op_events exists,
 * migration 129). The test creates and drops its own scratch table; every op_events assertion
 * filters by this test's own target ids and never counts the whole table.
 *
 * To pause or fail a statement the test wraps a REAL client in the pool injected through run's
 * options; no production test seam exists.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or OPEV_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { OP_EVENT_DATA_MAX_STRING } from '@mandrel/contracts';
import { requireScratchDb } from './helpers/scratchTestDb.js';

const DB = requireScratchDb('OPEV');

const TABLE = `opev_scratch_${process.pid}`;
/** How long writer B must stay pending while writer A holds its COMMIT. */
const BLOCKED_WAIT_MS = 600;
/** Fails in Postgres (NOT NULL violation) in place of the real op_events INSERT. */
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let uow: typeof import('../infra/db/unitOfWork.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let appDb: typeof import('../config/database.js');
let base: Pool;
let poolInsideAtStart = 0;
const targetIds: string[] = [];
const MODES = ['shadow', 'strict'] as const;

const newTarget = (): string => {
  const id = randomUUID();
  targetIds.push(id);
  return id;
};
const sleep = (ms: number) => new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms));
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

const WHO = {
  principalId: randomUUID(), delegatedBy: randomUUID(), credentialKind: 'bearer', credentialId: 'cred-1',
  actor: 'actor-1', connectionKey: 'conn-1', sessionId: 'sess-1', requestId: 'req-1', entry: 'mcp',
};
const spec = (mode: 'shadow' | 'strict', opId = 'context_store') => ({ opId, effect: 'write' as const, mode, who: WHO });
const eventFor = (targetId: string, data: Record<string, string | number | boolean | null> = { k: 'v' }) =>
  ({ targetType: 'context' as const, targetId, projectId: randomUUID(), data });

interface Hooks { holdCommit?: Promise<void>; onCommit?: () => void; failInsert?: boolean }
/** A pool whose clients are REAL, wrapped to record every statement and optionally hold/fail one. */
function injected(hooks: Hooks = {}) {
  const sent: string[] = [];
  const pool = {
    connect: async (): Promise<PoolClient> => {
      const c = await base.connect();
      const orig = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as unknown as { query: unknown }).query = async (...a: unknown[]) => {
        const text = textOf(a[0]);
        sent.push(text);
        if (text === 'COMMIT' && hooks.holdCommit) { hooks.onCommit?.(); await hooks.holdCommit; }
        if (hooks.failInsert && text.startsWith('INSERT INTO op_events')) return orig(FAILING_INSERT);
        return orig(...a);
      };
      const origRelease = c.release.bind(c);
      // The client goes back to the shared pool: take the wrapper off first.
      (c as unknown as { release: unknown }).release = (e?: Error | boolean) => {
        (c as unknown as { query: unknown }).query = orig;
        return origRelease(e);
      };
      return c;
    },
  };
  return { pool, sent };
}

const scratchRows = async (id: string) => (await base.query(`SELECT id FROM ${TABLE} WHERE id = $1`, [id])).rows.length;
const eventRows = async (id: string) => (await base.query('SELECT * FROM op_events WHERE target_id = $1 ORDER BY seq', [id])).rows;
const insertSql = `INSERT INTO ${TABLE} (id) VALUES ($1)`;

beforeAll(async () => {
  // Stubbed here (not at module scope) and restored in afterAll's finally: vitest.setup.ts fails any file that leaks env.
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  uow = await import('../infra/db/unitOfWork.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  appDb = await import('../config/database.js');
  base = new Pool({ host: DB.host, port: Number(DB.port), database: DB.name, user: DB.user, password: DB.password, max: 6 });
  await base.query(`CREATE TABLE ${TABLE} (id uuid PRIMARY KEY)`);
  poolInsideAtStart = guard.poolInsideUnitOfWorkCount();
});
afterAll(async () => {
  try {
    await base.query('DELETE FROM op_events WHERE target_id = ANY($1::uuid[])', [targetIds]);
    await base.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await base.end();
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

describe.each(MODES)('a unit of work appends its event as the last statement (%s)', (mode) => {
  test('one op_events row with every field, the callback row present, statements in order', async () => {
    const id = newTarget();
    const ev = eventFor(id, { s: 'abc', n: 7, b: true, z: null });
    const { pool, sent } = injected();
    const result = await uow.run(spec(mode), async (h) => {
      await h.query(insertSql, [id]);
      return { result: 'done', event: ev };
    }, { pool });
    expect(result).toBe('done');
    expect(await scratchRows(id)).toBe(1);
    const rows = await eventRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      op_id: 'context_store', effect: 'write', outcome: 'ok', schema_version: 1,
      project_id: ev.projectId, target_type: 'context', target_id: id, data: ev.data,
      principal_id: WHO.principalId, delegated_by: WHO.delegatedBy, credential_kind: 'bearer', credential_id: 'cred-1',
      actor: 'actor-1', connection_key: 'conn-1', session_id: 'sess-1', request_id: 'req-1', entry: 'mcp',
    });
    const iCallback = sent.indexOf(insertSql);
    const iLock = sent.findIndex((s) => s.startsWith('SELECT pg_advisory_xact_lock('));
    const iInsert = sent.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    expect(sent.filter((s) => s.startsWith('INSERT INTO op_events'))).toHaveLength(1);
    expect(iCallback).toBeGreaterThan(0);
    expect(iLock).toBeGreaterThan(iCallback);
    expect(iInsert).toBeGreaterThan(iLock);
    expect(sent.slice(iInsert + 1)).toEqual(mode === 'shadow' ? ['RELEASE SAVEPOINT op_event_append', 'COMMIT'] : ['COMMIT']);
  });

  test('a callback that throws leaves neither its row nor an op_events row', async () => {
    const id = newTarget();
    const boom = new Error('boom');
    const { pool, sent } = injected();
    await expect(uow.run(spec(mode), async (h) => {
      await h.query(insertSql, [id]);
      throw boom;
    }, { pool })).rejects.toBe(boom);
    expect(await scratchRows(id)).toBe(0);
    expect(await eventRows(id)).toHaveLength(0);
    expect(sent.some((s) => s.startsWith('INSERT INTO op_events'))).toBe(false);
  });
});

describe('commit order: seq order equals commit order', () => {
  test('writer B stays pending while A is held at COMMIT after its append; A.seq < B.seq', async () => {
    const idA = newTarget();
    const idB = newTarget();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let reachedCommit!: () => void;
    const aAtCommit = new Promise<void>((r) => { reachedCommit = r; });
    const a = injected({ holdCommit: held, onCommit: reachedCommit });
    const b = injected();

    const runA = uow.run(spec('strict', 'project_create'), async (h) => {
      await h.query(insertSql, [idA]);
      return { result: 'A', event: eventFor(idA) };
    }, { pool: a.pool });
    await aAtCommit; // A has appended (lock held) and is stopped at COMMIT
    expect(a.sent.some((s) => s.startsWith('INSERT INTO op_events'))).toBe(true);

    let bDone = false;
    const runB = uow.run(spec('strict', 'attachment_put'), async (h) => {
      await h.query(insertSql, [idB]);
      return { result: 'B', event: eventFor(idB) };
    }, { pool: b.pool }).then((v) => { bDone = true; return v; });

    expect(await Promise.race([runB, sleep(BLOCKED_WAIT_MS)])).toBe('timeout');
    expect(bDone).toBe(false);
    expect(await eventRows(idB)).toHaveLength(0);

    release();
    expect(await runA).toBe('A');
    expect(await runB).toBe('B');
    const [rowA] = await eventRows(idA);
    const [rowB] = await eventRows(idB);
    expect(BigInt(rowA.seq)).toBeLessThan(BigInt(rowB.seq));
  });
});

describe('append failure', () => {
  test('shadow: a database failure in the INSERT is counted once; run resolves; callback row kept; no event', async () => {
    const id = newTarget();
    const before = uow.opEventAppendFailureCount();
    const { pool, sent } = injected({ failInsert: true });
    const result = await uow.run(spec('shadow'), async (h) => {
      await h.query(insertSql, [id]);
      return { result: 'kept', event: eventFor(id) };
    }, { pool });
    expect(result).toBe('kept');
    expect(await scratchRows(id)).toBe(1);
    expect(await eventRows(id)).toHaveLength(0);
    expect(uow.opEventAppendFailureCount()).toBe(before + 1);
    expect(sent).toContain('SAVEPOINT op_event_append');
    expect(sent).toContain('ROLLBACK TO SAVEPOINT op_event_append');
  });

  test('strict: a database failure in the INSERT rejects; callback row absent; no event', async () => {
    const id = newTarget();
    const { pool, sent } = injected({ failInsert: true });
    await expect(uow.run(spec('strict'), async (h) => {
      await h.query(insertSql, [id]);
      return { result: 'lost', event: eventFor(id) };
    }, { pool })).rejects.toMatchObject({ code: '23502' });
    expect(await scratchRows(id)).toBe(0);
    expect(await eventRows(id)).toHaveLength(0);
    expect(sent.some((s) => s.startsWith('SAVEPOINT'))).toBe(false);
    expect(sent).toContain('ROLLBACK');
  });

  const refused: Array<[string, (id: string) => unknown]> = [
    ['data holds a nested object', (id) => ({ ...eventFor(id), data: { a: { b: 1 } } })],
    ['data holds a string one character too long', (id) => ({ ...eventFor(id), data: { s: 'x'.repeat(OP_EVENT_DATA_MAX_STRING + 1) } })],
    ['an extra top-level key content', (id) => ({ ...eventFor(id), content: 'the memory text' })],
  ];
  describe.each(refused)('an event whose %s is refused before any INSERT INTO op_events', (_name, make) => {
    test('strict rejects and rolls back', async () => {
      const id = newTarget();
      const { pool, sent } = injected();
      await expect(uow.run(spec('strict'), async (h) => {
        await h.query(insertSql, [id]);
        return { result: 'x', event: make(id) as never };
      }, { pool })).rejects.toThrow();
      expect(await scratchRows(id)).toBe(0);
      expect(await eventRows(id)).toHaveLength(0);
      expect(sent.some((s) => s.startsWith('INSERT INTO op_events'))).toBe(false);
    });

    test('shadow commits the callback row and counts the failure', async () => {
      const id = newTarget();
      const before = uow.opEventAppendFailureCount();
      const { pool, sent } = injected();
      const result = await uow.run(spec('shadow'), async (h) => {
        await h.query(insertSql, [id]);
        return { result: 'kept', event: make(id) as never };
      }, { pool });
      expect(result).toBe('kept');
      expect(await scratchRows(id)).toBe(1);
      expect(await eventRows(id)).toHaveLength(0);
      expect(uow.opEventAppendFailureCount()).toBe(before + 1);
      expect(sent.some((s) => s.startsWith('INSERT INTO op_events'))).toBe(false);
    });
  });
});

describe('types', () => {
  // Never executed: this block exists so type-check fails if either call below is accepted.
  test('a bare callback value and an omitted mode are compile errors', () => {
    async function onlyTypeChecked() {
      const { pool } = injected();
      const ev = eventFor(randomUUID());
      // @ts-expect-error the callback must return { result, event }; a bare value is refused
      await uow.run(spec('shadow'), async () => 'bare', { pool });
      // @ts-expect-error mode is required: there is no default
      await uow.run({ opId: 'context_store', effect: 'write', who: WHO }, async () => ({ result: 1, event: ev }), { pool });
    }
    expect(typeof onlyTypeChecked).toBe('function');
  });
});

describe('the pool-inside counter', () => {
  test('is unchanged by every run in this suite', () => {
    expect(guard.poolInsideUnitOfWorkCount()).toBe(poolInsideAtStart);
  });
});
