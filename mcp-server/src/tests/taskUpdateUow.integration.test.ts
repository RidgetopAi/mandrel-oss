/**
 * task_update, cancel_task and task_bulk_update run on the unit of work, strict, against the RUN database
 * (op_events exists, migration 129). Each op is driven through its real route handler with a CallContext,
 * exactly as decision_record / task_create are in decisionTaskCreateUow.integration.test.ts.
 *
 * The embedder is a recording fake; the database is real. To witness statement order and to force an op_events
 * append failure, the test wraps the clients the process pool hands out (a spy on `db.connect`). No production
 * test seam exists. Every row assertion filters by this test's own task ids; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or TUUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('TUUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let tasksMod: typeof import('../routes/tasks.routes.js');
let embedding: typeof import('../services/embedding.js');
let embeddingConfig: typeof import('../config/embeddingConfig.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let uow: typeof import('../services/taskUpdateUow.js');
let claimCfg: typeof import('../config/claimConfig.js');
let instancePrincipalId: string;
let savedClaimCfg: Record<string, unknown>;

const projectIds: string[] = [];
const marker = `tuuow-${randomUUID()}`;

/** Every statement the process pool's clients sent, in order. */
let timeline: string[] = [];
let failOpEventInsert = false;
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
    timeline.push('embed');
    const v = Array.from({ length: dims }, (_, i) => Math.sin(i + 1) / 40);
    return { embedding: v, model: 'fake', dimensions: dims };
  }) as any);
  restores.push(() => embedSpy.mockRestore());
}

async function newProject(): Promise<string> {
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`tuuow-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(id);
  return id;
}

/** stage pinned to 'draft': a bare INSERT is backfilled to 'ready' by the stage trigger, which the punch gate would refuse to edit. */
async function newTask(projectId: string, title: string): Promise<string> {
  return (await appDb.db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, progress)
     VALUES ($1, $2, 'general', 'medium', 'todo', 'draft', 10) RETURNING id`,
    [projectId, `${marker} ${title}`]
  )).rows[0].id as string;
}

const callFor = () =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-tuuow' } },
    { status: 'resolved', id: instancePrincipalId, kind: 'service', handle: 'instance', role: 'service' }
  );

const ctx = (call: ReturnType<typeof callFor> | null) => ({ connectionId: 'conn-tuuow', actor: 'declared-actor', call: call ?? undefined });
const update = (projectId: string, taskId: string, extra: Record<string, unknown>, call: ReturnType<typeof callFor> | null = callFor()) =>
  tasksMod.tasksRoutes.handleUpdate({ projectId, taskId, ...extra }, ctx(call));
const cancel = (projectId: string, taskId: string, extra: Record<string, unknown> = {}, call: ReturnType<typeof callFor> | null = callFor()) =>
  tasksMod.tasksRoutes.handleCancel({ projectId, taskId, ...extra }, ctx(call));
const bulk = (projectId: string, taskIds: string[], extra: Record<string, unknown>, call: ReturnType<typeof callFor> | null = callFor()) =>
  tasksMod.tasksRoutes.handleBulkUpdate({ projectId, task_ids: taskIds, ...extra }, ctx(call));

const eventRowsFor = async (id: string) => (await appDb.db.query('SELECT * FROM op_events WHERE target_id = $1 ORDER BY seq', [id])).rows;
const bulkEventRows = async (requestId: string) =>
  (await appDb.db.query('SELECT * FROM op_events WHERE request_id = $1 ORDER BY seq', [requestId])).rows;
const taskImage = async (id: string) =>
  (await appDb.db.query(
    `SELECT title, description, status, stage, priority, progress, assigned_to, tags, metadata, version, updated_at,
            claim_id::text AS claim_id, claim_actor, claim_expires_at, ${embeddingConfig.activeEmbeddingColumn()}::text AS vec
       FROM tasks WHERE id = $1`, [id])).rows[0];

async function liveClaim(taskId: string): Promise<string> {
  const claimId = randomUUID();
  await appDb.db.query(
    `UPDATE tasks SET claim_id = $2, claim_actor = 'holder', claim_expires_at = now() + interval '1 hour' WHERE id = $1`,
    [taskId, claimId]
  );
  return claimId;
}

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
  uow = await import('../services/taskUpdateUow.js');
  claimCfg = await import('../config/claimConfig.js');
  tasksMod = await import('../routes/tasks.routes.js');
  savedClaimCfg = { ...claimCfg.TASK_CLAIM_CONFIG };
  Object.assign(claimCfg.TASK_CLAIM_CONFIG, { enabled: true });
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    Object.assign(claimCfg.TASK_CLAIM_CONFIG, savedClaimCfg);
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM task_claim_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM tasks WHERE project_id = ANY($1::uuid[])', [projectIds]);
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
  installRecorders();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('task_update', () => {
  test('exactly one op_events row: op_id, target the task, who; data names fields only', async () => {
    const projectId = await newProject();
    const id = await newTask(projectId, 'event row');
    const call = callFor();
    const res = await update(projectId, id, { status: 'in_progress', progress: 40, title: `${marker} renamed secret title` }, call);
    expect(res.isError).toBeFalsy();
    const events = await eventRowsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'task_update', effect: 'write', outcome: 'ok', target_type: 'task', target_id: id, project_id: projectId,
      principal_id: instancePrincipalId, actor: 'declared-actor', request_id: call.requestId, entry: 'mcp',
    });
    expect(events[0].data).toEqual({ status: 'in_progress', stage: events[0].data.stage, fields: 'status,progress,title' });
    expect(JSON.stringify(events[0].data)).not.toContain('secret title');
    expect((await taskImage(id)).status).toBe('in_progress');
    // the unit's statements, in order: BEGIN, UPDATE tasks, op_events INSERT, COMMIT
    const iBegin = timeline.indexOf('BEGIN');
    const iRow = timeline.findIndex((s) => s.includes('UPDATE tasks SET'));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iRow).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iRow);
    expect(iCommit).toBeGreaterThan(iEv);
  });

  test('the re-embed (a remote call) runs only after COMMIT, and the vector is stored', async () => {
    const projectId = await newProject();
    const id = await newTask(projectId, 'reembed');
    await update(projectId, id, { description: `${marker} new description` });
    const iCommit = timeline.indexOf('COMMIT');
    const iEmbed = timeline.indexOf('embed');
    expect(iEmbed).toBeGreaterThan(iCommit);
    expect((await taskImage(id)).vec).not.toBeNull();
  });

  test('an update refused by the live-claim fence writes no task change and no event', async () => {
    const projectId = await newProject();
    const id = await newTask(projectId, 'fenced');
    await liveClaim(id);
    const before = await taskImage(id);
    const res = await update(projectId, id, { status: 'in_progress', progress: 90 });
    expect(res.isError).toBe(true);
    expect(await taskImage(id)).toEqual(before);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });

  test('a forced append failure leaves the task row as it was before the call', async () => {
    const projectId = await newProject();
    const id = await newTask(projectId, 'append failure');
    const before = await taskImage(id);
    failOpEventInsert = true;
    const res = await update(projectId, id, { status: 'in_progress', progress: 90, description: `${marker} d` });
    expect(res.isError).toBe(true);
    expect(await taskImage(id)).toEqual(before);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });

  test('the pool-inside-unit-of-work count for the call is 0', async () => {
    const projectId = await newProject();
    const id = await newTask(projectId, 'pool count');
    const before = guard.poolInsideUnitOfWorkCount();
    await update(projectId, id, { status: 'in_progress', title: `${marker} t2` });
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('a call with no CallContext updates the row, writes no event, and moves the without-call counter by 1', async () => {
    const projectId = await newProject();
    const id = await newTask(projectId, 'no call');
    const before = uow.taskWriteWithoutCallCount('task_update');
    const res = await update(projectId, id, { progress: 55 }, null);
    expect(res.isError).toBeFalsy();
    expect((await taskImage(id)).progress).toBe(55);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(uow.taskWriteWithoutCallCount('task_update') - before).toBe(1);
  });
});

describe('cancel_task', () => {
  test('exactly one op_events row, op_id cancel_task, target the task', async () => {
    const projectId = await newProject();
    const id = await newTask(projectId, 'cancel');
    const call = callFor();
    const res = await cancel(projectId, id, {}, call);
    expect(res.isError).toBeFalsy();
    const events = await eventRowsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ op_id: 'cancel_task', target_type: 'task', target_id: id, project_id: projectId, request_id: call.requestId });
    expect(events[0].data).toMatchObject({ status: 'cancelled', fields: 'status' });
    expect((await taskImage(id)).status).toBe('cancelled');
  });

  test('a cancel refused by the live-claim fence writes no change and no event', async () => {
    const projectId = await newProject();
    const id = await newTask(projectId, 'cancel fenced');
    await liveClaim(id);
    const before = await taskImage(id);
    const res = await cancel(projectId, id);
    expect(res.isError).toBe(true);
    expect(await taskImage(id)).toEqual(before);
    expect(await eventRowsFor(id)).toHaveLength(0);
  });
});

describe('task_bulk_update', () => {
  test('over 3 tasks: exactly ONE op_events row, target_id null, data.task_count 3', async () => {
    const projectId = await newProject();
    const ids = [await newTask(projectId, 'b1'), await newTask(projectId, 'b2'), await newTask(projectId, 'b3')];
    const call = callFor();
    const res = await bulk(projectId, ids, { status: 'in_progress' }, call);
    expect(res.isError).toBeFalsy();
    const events = await bulkEventRows(call.requestId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'task_bulk_update', effect: 'write', outcome: 'ok', target_type: 'task', target_id: null, project_id: projectId,
      principal_id: instancePrincipalId, actor: 'declared-actor',
    });
    expect(events[0].data).toEqual({ task_count: 3, status: 'in_progress', stage: null });
    for (const id of ids) expect((await taskImage(id)).status).toBe('in_progress');
    expect((await appDb.db.query('SELECT count(*)::int AS n FROM op_events WHERE target_id = ANY($1::uuid[])', [ids])).rows[0].n).toBe(0);
    const iBegin = timeline.indexOf('BEGIN');
    const iRow = timeline.findIndex((s) => s.includes('UPDATE tasks'));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iRow).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iRow);
    expect(iCommit).toBeGreaterThan(iEv);
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
  });

  test('with one row held by a live claim the event counts only the rows written', async () => {
    const projectId = await newProject();
    const ids = [await newTask(projectId, 'f1'), await newTask(projectId, 'f2'), await newTask(projectId, 'f3')];
    await liveClaim(ids[2]);
    const call = callFor();
    const res = await bulk(projectId, ids, { status: 'in_progress' }, call);
    expect(res.isError).toBeFalsy();
    const events = await bulkEventRows(call.requestId);
    expect(events).toHaveLength(1);
    expect(events[0].data.task_count).toBe(2);
    expect((await taskImage(ids[2])).status).toBe('todo');
  });

  test('a bulk update in which the fence refused every row writes no change and no event', async () => {
    const projectId = await newProject();
    const ids = [await newTask(projectId, 'a1'), await newTask(projectId, 'a2')];
    for (const id of ids) await liveClaim(id);
    const before = await Promise.all(ids.map(taskImage));
    const call = callFor();
    await bulk(projectId, ids, { status: 'in_progress', priority: 'high' }, call);
    expect(await Promise.all(ids.map(taskImage))).toEqual(before);
    expect(await bulkEventRows(call.requestId)).toHaveLength(0);
  });

  test('a forced append failure leaves every task row as it was before the call', async () => {
    const projectId = await newProject();
    const ids = [await newTask(projectId, 'x1'), await newTask(projectId, 'x2'), await newTask(projectId, 'x3')];
    const before = await Promise.all(ids.map(taskImage));
    failOpEventInsert = true;
    const call = callFor();
    const res = await bulk(projectId, ids, { status: 'in_progress', priority: 'high' }, call);
    expect(res.isError).toBe(true);
    expect(await Promise.all(ids.map(taskImage))).toEqual(before);
    expect(await bulkEventRows(call.requestId)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });

  test('the pool-inside-unit-of-work count for the call is 0', async () => {
    const projectId = await newProject();
    const ids = [await newTask(projectId, 'p1'), await newTask(projectId, 'p2')];
    const before = guard.poolInsideUnitOfWorkCount();
    await bulk(projectId, ids, { priority: 'high' });
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('a call with no CallContext updates the rows, writes no event, and moves the without-call counter by 1', async () => {
    const projectId = await newProject();
    const ids = [await newTask(projectId, 'n1'), await newTask(projectId, 'n2')];
    const before = uow.taskWriteWithoutCallCount('task_bulk_update');
    const res = await bulk(projectId, ids, { status: 'in_progress' }, null);
    expect(res.isError).toBeFalsy();
    expect((await taskImage(ids[0])).status).toBe('in_progress');
    expect(uow.taskWriteWithoutCallCount('task_bulk_update') - before).toBe(1);
  });
});
