/**
 * W3.2 punch 13/17 — context_store always runs on the unit of work in strict mode,
 * against the RUN database (op_events exists, migration 129).
 *
 * The embedder is a recording fake; the database is real. To witness statement order and to
 * force an op_events append failure, the test wraps the clients the process pool hands out (a
 * spy on `db.connect`), exactly as opEventsAppend.integration.test.ts wraps its injected pool.
 * No production test seam exists. Every row assertion filters by this test's own content marker
 * or target ids; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or CSUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('CSUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let handler: typeof import('../handlers/context.js');
let embedding: typeof import('../services/embedding.js');
let embeddingConfig: typeof import('../config/embeddingConfig.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let svc: typeof import('../services/contextStoreUow.js');
let instancePrincipalId: string;

const projectIds: string[] = [];
const marker = `csuow-${randomUUID()}`;

/** Every statement the process pool's clients sent, plus the embedder's start/end, in order. */
let timeline: string[] = [];
let failOpEventInsert = false;
let embedMode: 'ok' | 'fail' = 'ok';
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

  const dims = embeddingConfig.activeEmbedder().dimensions;
  const embedSpy = vi.spyOn(embedding.embeddingService, 'generateEmbedding').mockImplementation((async () => {
    timeline.push('embed:start');
    await new Promise((r) => setTimeout(r, 15));
    timeline.push('embed:end');
    if (embedMode === 'fail') throw new Error('embedder down');
    const v = Array.from({ length: dims }, (_, i) => Math.sin(i + 1));
    return { embedding: v, model: 'fake', dimensions: dims };
  }) as any);
  restores.push(() => embedSpy.mockRestore());
}

async function newProject(): Promise<string> {
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`csuow-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(id);
  return id;
}

const callFor = (principalId = instancePrincipalId) =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-csuow' } },
    { status: 'resolved', id: principalId, kind: 'service', handle: 'instance', role: 'service' }
  );

const contentRows = async (content: string) =>
  (await appDb.db.query('SELECT id, embedding_gemma IS NOT NULL AS g, embedding IS NOT NULL AS m FROM contexts WHERE content = $1', [content])).rows;
const eventRowsFor = async (id: string) => (await appDb.db.query('SELECT * FROM op_events WHERE target_id = $1 ORDER BY seq', [id])).rows;

beforeAll(async () => {
  // Stubbed here (not at module scope) and restored in afterAll's finally: vitest.setup.ts fails any file that leaks env.
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  embedding = await import('../services/embedding.js');
  embeddingConfig = await import('../config/embeddingConfig.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  svc = await import('../services/contextStoreUow.js');
  handler = await import('../handlers/context.js');
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    await appDb.db.query(
      'DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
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
  embedMode = 'ok';
  installRecorders();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

const store = (projectId: string, content: string, call = callFor()) =>
  handler.contextHandler.storeContext({ projectId, type: 'note', content, tags: [], call });

describe('strict: the event row', () => {
  test('(2) exactly one op_events row: op_id, target, instance principal, declared actor, request id', async () => {
    const projectId = await newProject();
    const call = callFor();
    const stored = await store(projectId, `${marker} strict event row`, call);
    const events = await eventRowsFor(stored.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'context_store',
      effect: 'write',
      outcome: 'ok',
      target_type: 'context',
      target_id: stored.id,
      project_id: projectId,
      principal_id: instancePrincipalId,
      actor: 'declared-actor',
      request_id: call.requestId,
      entry: 'mcp',
    });
    expect(events[0].data).toEqual({ context_type: 'note', embedded: true });
    // the unit's statements, in order: BEGIN, context INSERT, op_events lock + INSERT, COMMIT
    const iBegin = timeline.indexOf('BEGIN');
    const iCtx = timeline.findIndex((s) => s.includes('INSERT INTO contexts'));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iCtx).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iCtx);
    expect(iCommit).toBeGreaterThan(iEv);
  });

  test('a caller with no CallContext takes the legacy path (no event) and is counted', async () => {
    const projectId = await newProject();
    const before = svc.contextStoreWithoutCallCount();
    const stored = await handler.contextHandler.storeContext({ projectId, type: 'note', content: `${marker} no call` });
    expect(await eventRowsFor(stored.id)).toHaveLength(0);
    expect(svc.contextStoreWithoutCallCount()).toBe(before + 1);
  });
});

describe('(3) a forced op_events append failure', () => {
  test('strict leaves NO context row and returns an error', async () => {
    const projectId = await newProject();
    const content = `${marker} strict append failure`;
    failOpEventInsert = true;
    await expect(store(projectId, content)).rejects.toThrow(/Context storage failed/);
    expect(await contentRows(content)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });
});

describe('(4) an embedder failure', () => {
  test('the context is stored with no vector, and so is its event', async () => {
    const projectId = await newProject();
    const content = `${marker} embedder down`;
    embedMode = 'fail';
    const stored = await store(projectId, content);
    const rows = await contentRows(content);
    expect(rows).toHaveLength(1);
    expect(rows[0].g).toBe(false);
    expect(rows[0].m).toBe(false);
    const events = await eventRowsFor(stored.id);
    expect(events).toHaveLength(1);
    expect(events[0].data).toEqual({ context_type: 'note', embedded: false });
  });
});

describe('(5) and (6) what happens before BEGIN, and what the pool sees', () => {
  test('(5) the embedder call resolves before BEGIN is sent', async () => {
    const projectId = await newProject();
    await store(projectId, `${marker} order witness`);
    const iEnd = timeline.lastIndexOf('embed:end');
    const iBegin = timeline.indexOf('BEGIN');
    expect(timeline.filter((s) => s === 'embed:start')).toHaveLength(1);
    expect(iEnd).toBeGreaterThanOrEqual(0);
    expect(iBegin).toBeGreaterThan(iEnd);
  });

  test('(6) the pool-inside-unit-of-work count for the call is 0', async () => {
    const projectId = await newProject();
    const before = guard.poolInsideUnitOfWorkCount();
    await store(projectId, `${marker} pool count`);
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });
});
