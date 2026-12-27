/**
 * context_bulk_delete runs on the unit of work, strict, against the RUN database (op_events exists,
 * migration 129). It is driven through its real route handler with a CallContext, as
 * archiveUow.integration.test.ts does for the single archive.
 *
 * To force an op_events append failure the test wraps the clients the process pool hands out (a spy on
 * `db.connect`); no production test seam exists. Every row assertion filters by this test's own ids.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or CBDEL_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('CBDEL');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let ctxMod: typeof import('../routes/context.routes.js');
let uow: typeof import('../services/archiveUow.js');
let contracts: typeof import('@mandrel/contracts');
let instancePrincipalId: string;

const projectIds: string[] = [];
const marker = `cbdel${randomUUID().replace(/-/g, '').slice(0, 12)}`;

let failOpEventInsert = false;
const restores: Array<() => void> = [];
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

/** Wrap the clients the process pool hands out so the op_events INSERT can be made to fail. */
function installRecorder(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const spy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
    if (typeof a[0] === 'function') return (origConnect as any)(...a);
    const c = await origConnect();
    const orig = c.query.bind(c) as (...x: unknown[]) => Promise<unknown>;
    const origRelease = c.release.bind(c);
    c.query = async (...x: unknown[]) => {
      if (failOpEventInsert && textOf(x[0]).startsWith('INSERT INTO op_events')) return orig(FAILING_INSERT);
      return orig(...x);
    };
    c.release = (e?: Error | boolean) => {
      c.query = orig;
      return origRelease(e);
    };
    return c;
  }) as any);
  restores.push(() => spy.mockRestore());
}

async function newProject(): Promise<string> {
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`cbdel-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(id);
  return id;
}

async function insertContext(projectId: string, archived = false): Promise<string> {
  return (await appDb.db.query(
    `INSERT INTO contexts (project_id, context_type, content, tags, archived_at)
     VALUES ($1, 'planning', $2, ARRAY[$3], $4) RETURNING id`,
    [projectId, `${marker} body`, `${marker}-tag`, archived ? new Date() : null])).rows[0].id as string;
}

const archivedAtOf = async (id: string): Promise<string | null> =>
  (await appDb.db.query('SELECT archived_at::text AS a FROM contexts WHERE id = $1', [id])).rows[0].a;
const eventsFor = async (projectId: string) =>
  (await appDb.db.query(`SELECT * FROM op_events WHERE op_id = 'context_bulk_delete' AND project_id = $1 ORDER BY seq`, [projectId])).rows;

const callFor = () =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-cbdel' } },
    { status: 'resolved', id: instancePrincipalId, kind: 'service', handle: 'instance', role: 'service' }
  );
const ctx = (call: ReturnType<typeof callFor> | undefined) => ({ connectionId: 'conn-cbdel', actor: 'declared-actor', call });

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  uow = await import('../services/archiveUow.js');
  ctxMod = await import('../routes/context.routes.js');
  contracts = await import('@mandrel/contracts');
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM contexts WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  failOpEventInsert = false;
  installRecorder();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('context_bulk_delete', () => {
  test('three ids, one in another project: two archived, one op_events row, the other project untouched', async () => {
    const p = await newProject();
    const other = await newProject();
    const a = await insertContext(p);
    const b = await insertContext(p);
    const foreign = await insertContext(other);
    const call = callFor();

    const res = await ctxMod.contextRoutes.handleBulkDelete({ projectId: p, contextIds: [a, b, foreign] }, ctx(call));

    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as { action: string; archived: number; contextIds: string[] };
    expect(sc.action).toBe('archived');
    expect(sc.archived).toBe(2);
    expect([...sc.contextIds].sort()).toEqual([a, b].sort());
    expect(await archivedAtOf(a)).not.toBeNull();
    expect(await archivedAtOf(b)).not.toBeNull();
    expect(await archivedAtOf(foreign)).toBeNull();

    const events = await eventsFor(p);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'context_bulk_delete', effect: 'write', outcome: 'ok', target_type: 'context', target_id: null,
      project_id: p, principal_id: instancePrincipalId, actor: 'declared-actor', request_id: call.requestId, entry: 'mcp',
    });
    expect(events[0].data).toEqual({ archived: true, count: 2 });
    expect(await eventsFor(other)).toHaveLength(0);
  });

  test('with the event append forced to fail, no context is archived and the call rejects', async () => {
    const p = await newProject();
    const a = await insertContext(p);
    const b = await insertContext(p);
    failOpEventInsert = true;

    const res = await ctxMod.contextRoutes.handleBulkDelete({ projectId: p, contextIds: [a, b] }, ctx(callFor()));

    expect(res.isError).toBe(true);
    expect(await archivedAtOf(a)).toBeNull();
    expect(await archivedAtOf(b)).toBeNull();
    expect(await eventsFor(p)).toHaveLength(0);
  });

  test('already-archived and unknown ids are skipped; a call that flips nothing writes no event', async () => {
    const p = await newProject();
    const live = await insertContext(p);
    const done = await insertContext(p, true);
    const doneAt = await archivedAtOf(done);

    const res = await ctxMod.contextRoutes.handleBulkDelete({ projectId: p, contextIds: [live, done, randomUUID()] }, ctx(callFor()));
    expect((res.structuredContent as { archived: number; contextIds: string[] })).toMatchObject({ archived: 1, contextIds: [live] });
    expect(await archivedAtOf(done)).toBe(doneAt);
    expect(await eventsFor(p)).toHaveLength(1);

    const again = await ctxMod.contextRoutes.handleBulkDelete({ projectId: p, contextIds: [live, done] }, ctx(callFor()));
    expect(again.isError).toBeFalsy();
    expect((again.structuredContent as { archived: number; contextIds: string[] })).toMatchObject({ archived: 0, contextIds: [] });
    expect(await eventsFor(p)).toHaveLength(1);
  });

  test('without a CallContext it still archives, on the pool, and is counted', async () => {
    const p = await newProject();
    const a = await insertContext(p);
    const before = uow.bulkArchiveWithoutCallCount();
    const res = await ctxMod.contextRoutes.handleBulkDelete({ projectId: p, contextIds: [a] }, ctx(undefined));
    expect((res.structuredContent as { archived: number }).archived).toBe(1);
    expect(uow.bulkArchiveWithoutCallCount()).toBe(before + 1);
    expect(await eventsFor(p)).toHaveLength(0);
  });

  test('the id cap is the contracts constant and the op rejects an empty list and an over-cap list', async () => {
    const { validateToolArguments } = await import('../middleware/validation.js');
    const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
    const cap = contracts.CONTEXT_BULK_DELETE_MAX_IDS;
    expect(() => validateToolArguments('context_bulk_delete', { contextIds: ids(cap) })).not.toThrow();
    expect(() => validateToolArguments('context_bulk_delete', { contextIds: ids(cap + 1) })).toThrow();
    expect(() => validateToolArguments('context_bulk_delete', { contextIds: [] })).toThrow();
    expect(() => validateToolArguments('context_bulk_delete', { contextIds: ['a1b2c3d4'] })).toThrow();
  });
});
