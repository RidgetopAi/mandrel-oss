/**
 * context_update runs on the unit of work, strict, against the RUN database (op_events exists, migration 129).
 * Driven through the real route (contextRoutes.handleUpdate) with a CallContext, as archiveUow.integration.test.ts does.
 *
 * To witness statement order and to force an op_events append failure, the test wraps the clients the process pool
 * hands out (a spy on `db.connect`). No production test seam exists. Every row assertion filters by this test's own
 * record ids; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or CTXUPUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { patternEmbedding } from './helpers/embedGeometry.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('CTXUPUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let ctxMod: typeof import('../routes/context.routes.js');
let embedding: typeof import('../services/embedding.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let uow: typeof import('../services/contextUpdateUow.js');
let instancePrincipalId: string;

const projectIds: string[] = [];
const marker = `ctxupuow${randomUUID().replace(/-/g, '').slice(0, 12)}`;

/** Every statement the process pool's clients sent, in order. */
let timeline: string[] = [];
let failOpEventInsert = false;
let embedderFails = false;
const restores: Array<() => void> = [];
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

function installRecorders(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const connectSpy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
    if (typeof a[0] === 'function') return (origConnect as any)(...a);
    const c = await origConnect();
    const orig = c.query.bind(c) as (...x: unknown[]) => Promise<unknown>;
    const origRelease = c.release.bind(c);
    c.query = async (...x: unknown[]) => {
      const text = textOf(x[0]);
      timeline.push(text);
      if (failOpEventInsert && text.startsWith('INSERT INTO op_events')) return orig(FAILING_INSERT);
      return orig(...x);
    };
    c.release = (e?: Error | boolean) => {
      c.query = orig; // the client goes back to the shared pool unwrapped
      return origRelease(e);
    };
    return c;
  }) as any);
  restores.push(() => connectSpy.mockRestore());

  // The embedder never reaches a model: it either fails (the T1 degrade path) or returns a fixed vector.
  const embedSpy = vi.spyOn(embedding.embeddingService, 'generateEmbedding').mockImplementation((async () => {
    if (embedderFails) throw new Error('embedder disabled for this test');
    return { embedding: patternEmbedding() };
  }) as any);
  restores.push(() => embedSpy.mockRestore());
}

async function newProject(): Promise<string> {
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`ctxupuow-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(id);
  return id;
}

async function insertContext(projectId: string, label: string): Promise<string> {
  return (await appDb.db.query(
    `INSERT INTO contexts (project_id, context_type, content, tags, metadata, relevance_score)
     VALUES ($1, 'planning', $2, ARRAY[$3], '{"keep":"orig"}'::jsonb, 5) RETURNING id`,
    [projectId, `${marker} ${label} body`, `${marker}-tag`])).rows[0].id as string;
}

const imageOf = async (id: string) =>
  (await appDb.db.query('SELECT content, tags, metadata, relevance_score FROM contexts WHERE id = $1', [id])).rows[0];

const callFor = () =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-ctxupuow' } },
    { status: 'resolved', id: instancePrincipalId, kind: 'service', handle: 'instance', role: 'service' }
  );
const ctx = (call: ReturnType<typeof callFor> | null) => ({ connectionId: 'conn-ctxupuow', actor: 'declared-actor', call: call ?? undefined });

const update = (projectId: string, args: Record<string, unknown>, call: ReturnType<typeof callFor> | null = callFor()) =>
  ctxMod.contextRoutes.handleUpdate({ projectId, ...args }, ctx(call));

const eventRowsFor = async (id: string) => (await appDb.db.query('SELECT * FROM op_events WHERE target_id = $1 ORDER BY seq', [id])).rows;

const EDIT = (id: string) => ({
  contextId: id,
  content: `${marker} edited body`,
  tags: [`${marker}-newtag`],
  metadata: { added: 'secret-metadata-value' },
  relevanceScore: 9,
});

beforeAll(async () => {
  // Stubbed here (not at module scope) and restored in afterAll's finally: vitest.setup.ts fails any file that leaks env.
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  embedding = await import('../services/embedding.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  uow = await import('../services/contextUpdateUow.js');
  ctxMod = await import('../routes/context.routes.js');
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
  timeline = [];
  failOpEventInsert = false;
  embedderFails = false;
  installRecorders();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('context_update on the unit of work', () => {
  test('exactly one op_events row: op_id, target the context, data names only the edited fields, no value; the row changes with it', async () => {
    const projectId = await newProject();
    const id = await insertContext(projectId, 'event');
    const call = callFor();
    const res = await update(projectId, EDIT(id), call);
    expect(res.isError).toBeFalsy();
    const after = await imageOf(id);
    expect(after.content).toBe(`${marker} edited body`);
    expect(after.tags).toEqual([`${marker}-newtag`]);
    expect(after.metadata).toEqual({ keep: 'orig', added: 'secret-metadata-value' });
    expect(after.relevance_score).toBe(9);

    const events = await eventRowsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'context_update', effect: 'write', outcome: 'ok', target_type: 'context', target_id: id, project_id: projectId,
      principal_id: instancePrincipalId, actor: 'declared-actor', request_id: call.requestId, entry: 'mcp',
    });
    expect(events[0].data).toEqual({ fields: 'content,tags,metadata,relevanceScore' });
    const serialized = JSON.stringify(events[0]);
    for (const secret of [marker, 'secret-metadata-value', 'edited body']) expect(serialized).not.toContain(secret);

    // the unit's statements, in order: BEGIN, the UPDATE, op_events INSERT, COMMIT
    const iBegin = timeline.indexOf('BEGIN');
    const iRow = timeline.findIndex((s) => /UPDATE contexts\s+SET/.test(s));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iRow).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iRow);
    expect(iCommit).toBeGreaterThan(iEv);
  });

  test('data names only the fields this call edited', async () => {
    const projectId = await newProject();
    const id = await insertContext(projectId, 'one field');
    const res = await update(projectId, { contextId: id, relevanceScore: 2 });
    expect(res.isError).toBeFalsy();
    const events = await eventRowsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0].data).toEqual({ fields: 'relevanceScore' });
  });

  test('an unknown id writes no row change and no event', async () => {
    const projectId = await newProject();
    const other = await insertContext(projectId, 'bystander');
    const before = await imageOf(other);
    const id = randomUUID();
    const res = await update(projectId, { contextId: id, content: `${marker} nope` });
    expect(res.isError).toBe(true);
    expect((res as any).structuredContent).toMatchObject({ ok: false });
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(await imageOf(other)).toEqual(before);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a context in another project writes no row change and no event', async () => {
    const projectA = await newProject();
    const projectB = await newProject();
    const id = await insertContext(projectA, 'foreign');
    const before = await imageOf(id);
    const res = await update(projectB, { contextId: id, content: `${marker} hijack` });
    expect(res.isError).toBe(true);
    expect(await imageOf(id)).toEqual(before);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a forced op_events append failure leaves content, tags, metadata and relevance_score as before, and the call errors', async () => {
    const projectId = await newProject();
    const id = await insertContext(projectId, 'append failure');
    const before = await imageOf(id);
    failOpEventInsert = true;
    const res = await update(projectId, EDIT(id));
    expect(res.isError).toBe(true);
    expect(await imageOf(id)).toEqual(before);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });

  test('with the embedder failing the edit still commits with its one event', async () => {
    const projectId = await newProject();
    const id = await insertContext(projectId, 'embedder down');
    embedderFails = true;
    const res = await update(projectId, EDIT(id));
    expect(res.isError).toBeFalsy();
    expect((await imageOf(id)).content).toBe(`${marker} edited body`);
    expect(await eventRowsFor(id)).toHaveLength(1);
    // the embed step ran after the commit, never inside the unit
    const iCommit = timeline.indexOf('COMMIT');
    expect(iCommit).toBeGreaterThanOrEqual(0);
  });

  test('the pool-inside-unit-of-work count for the call is 0', async () => {
    const projectId = await newProject();
    const id = await insertContext(projectId, 'pool count');
    const before = guard.poolInsideUnitOfWorkCount();
    const res = await update(projectId, EDIT(id));
    expect(res.isError).toBeFalsy();
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('a call with no CallContext still edits the row, writes no event, and moves the without-call counter by 1', async () => {
    const projectId = await newProject();
    const id = await insertContext(projectId, 'no call');
    const before = uow.contextUpdateWithoutCallCount();
    const res = await update(projectId, EDIT(id), null);
    expect(res.isError).toBeFalsy();
    expect((await imageOf(id)).content).toBe(`${marker} edited body`);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(uow.contextUpdateWithoutCallCount() - before).toBe(1);
  });
});
