/**
 * context_delete / context_restore / decision_delete / decision_restore / task_delete / task_restore run on the
 * unit of work, strict, against the RUN database (op_events exists, migration 129). Each op is driven through
 * its real route handler with a CallContext, as taskUpdateUow.integration.test.ts does for task_update.
 *
 * To witness statement order and to force an op_events append failure, the test wraps the clients the process
 * pool hands out (a spy on `db.connect`). No production test seam exists. Every row assertion filters by this
 * test's own record ids; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or ARCUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('ARCUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let ctxMod: typeof import('../routes/context.routes.js');
let decMod: typeof import('../routes/decisions.routes.js');
let taskMod: typeof import('../routes/tasks.routes.js');
let taskHandlerMod: typeof import('../handlers/tasks.js');
let embedding: typeof import('../services/embedding.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let uow: typeof import('../services/archiveUow.js');
let claimCfg: typeof import('../config/claimConfig.js');
let instancePrincipalId: string;
let savedClaimCfg: Record<string, unknown>;

const projectIds: string[] = [];
const marker = `arcuow${randomUUID().replace(/-/g, '').slice(0, 12)}`;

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

  // Query embedding fails, so every search degrades to its text path: deterministic, and the marker is the query.
  const embedSpy = vi.spyOn(embedding.embeddingService, 'generateEmbedding').mockImplementation((async () => {
    throw new Error('embedder disabled for this test');
  }) as any);
  restores.push(() => embedSpy.mockRestore());
}

async function newProject(): Promise<string> {
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`arcuow-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(id);
  return id;
}

type Kind = 'context' | 'decision' | 'task';
const TABLE: Record<Kind, string> = { context: 'contexts', decision: 'technical_decisions', task: 'tasks' };

async function insertRecord(kind: Kind, projectId: string, archived: boolean, label: string): Promise<string> {
  const at = archived ? new Date() : null;
  if (kind === 'context') {
    return (await appDb.db.query(
      `INSERT INTO contexts (project_id, context_type, content, tags, archived_at)
       VALUES ($1, 'planning', $2, ARRAY[$3], $4) RETURNING id`,
      [projectId, `${marker} ${label} context body`, `${marker}-tag`, at])).rows[0].id as string;
  }
  if (kind === 'decision') {
    return (await appDb.db.query(
      `INSERT INTO technical_decisions (project_id, decision_type, title, description, rationale, impact_level, tags, archived_at)
       VALUES ($1, 'database', $2, $3, 'r', 'medium', ARRAY[$4], $5) RETURNING id`,
      [projectId, `${marker} ${label} decision`, `${marker} ${label} decision description`, `${marker}-tag`, at])).rows[0].id as string;
  }
  return (await appDb.db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, progress, tags, archived_at)
     VALUES ($1, $2, 'general', 'medium', 'todo', 'draft', 10, ARRAY[$3], $4) RETURNING id`,
    [projectId, `${marker} ${label} task`, `${marker}-tag`, at])).rows[0].id as string;
}

const imageOf = async (kind: Kind, id: string) =>
  (await appDb.db.query(
    `SELECT archived_at::text AS archived_at${kind === 'task' ? ', claim_id::text AS claim_id' : ''} FROM ${TABLE[kind]} WHERE id = $1`,
    [id])).rows[0];

const callFor = () =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-arcuow' } },
    { status: 'resolved', id: instancePrincipalId, kind: 'service', handle: 'instance', role: 'service' }
  );
const ctx = (call: ReturnType<typeof callFor> | null) => ({ connectionId: 'conn-arcuow', actor: 'declared-actor', call: call ?? undefined });

type OpId = 'context_delete' | 'context_restore' | 'decision_delete' | 'decision_restore' | 'task_delete' | 'task_restore';
const OPS: Array<{ op: OpId; kind: Kind; archives: boolean }> = [
  { op: 'context_delete', kind: 'context', archives: true },
  { op: 'context_restore', kind: 'context', archives: false },
  { op: 'decision_delete', kind: 'decision', archives: true },
  { op: 'decision_restore', kind: 'decision', archives: false },
  { op: 'task_delete', kind: 'task', archives: true },
  { op: 'task_restore', kind: 'task', archives: false },
];

function invoke(op: OpId, projectId: string, id: string, call: ReturnType<typeof callFor> | null = callFor(), extra: Record<string, unknown> = {}) {
  switch (op) {
    case 'context_delete': return ctxMod.contextRoutes.handleDelete({ projectId, contextId: id }, ctx(call));
    case 'context_restore': return ctxMod.contextRoutes.handleRestore({ projectId, contextId: id }, ctx(call));
    case 'decision_delete': return decMod.decisionsRoutes.handleDelete({ projectId, decisionId: id }, ctx(call));
    case 'decision_restore': return decMod.decisionsRoutes.handleRestore({ projectId, decisionId: id }, ctx(call));
    case 'task_delete': return taskMod.tasksRoutes.handleDelete({ projectId, taskId: id, ...extra }, ctx(call));
    case 'task_restore': return taskMod.tasksRoutes.handleRestore({ projectId, taskId: id }, ctx(call));
  }
}

const eventRowsFor = async (id: string) => (await appDb.db.query('SELECT * FROM op_events WHERE target_id = $1 ORDER BY seq', [id])).rows;

async function liveClaim(taskId: string): Promise<void> {
  await appDb.db.query(
    `UPDATE tasks SET claim_id = $2, claim_actor = 'holder', claim_expires_at = now() + interval '1 hour' WHERE id = $1`,
    [taskId, randomUUID()]
  );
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
  guard = await import('../infra/db/poolScopeGuard.js');
  uow = await import('../services/archiveUow.js');
  claimCfg = await import('../config/claimConfig.js');
  ctxMod = await import('../routes/context.routes.js');
  decMod = await import('../routes/decisions.routes.js');
  taskMod = await import('../routes/tasks.routes.js');
  taskHandlerMod = await import('../handlers/tasks.js');
  savedClaimCfg = { ...claimCfg.TASK_CLAIM_CONFIG };
  Object.assign(claimCfg.TASK_CLAIM_CONFIG, { enabled: true });
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    Object.assign(claimCfg.TASK_CLAIM_CONFIG, savedClaimCfg);
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM task_claim_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
    for (const t of Object.values(TABLE)) await appDb.db.query(`DELETE FROM ${t} WHERE project_id = ANY($1::uuid[])`, [projectIds]);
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

describe.each(OPS)('$op', ({ op, kind, archives }) => {
  test('exactly one op_events row: op_id, target the record, data.archived, who; the row flips with it', async () => {
    const projectId = await newProject();
    const id = await insertRecord(kind, projectId, !archives, 'event');
    const call = callFor();
    const res = await invoke(op, projectId, id, call);
    expect(res.isError).toBeFalsy();
    const events = await eventRowsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: op, effect: 'write', outcome: 'ok', target_type: kind, target_id: id, project_id: projectId,
      principal_id: instancePrincipalId, actor: 'declared-actor', request_id: call.requestId, entry: 'mcp',
    });
    expect(events[0].data).toEqual({ archived: archives });
    expect((await imageOf(kind, id)).archived_at === null).toBe(!archives);
    // the unit's statements, in order: BEGIN, the UPDATE, op_events INSERT, COMMIT
    const iBegin = timeline.indexOf('BEGIN');
    const iRow = timeline.findIndex((s) => s.includes(`UPDATE ${TABLE[kind]} SET archived_at`));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iRow).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iRow);
    expect(iCommit).toBeGreaterThan(iEv);
  });

  test(`${archives ? 'an already-archived' : 'a live'} record: today's response, no event, no change`, async () => {
    const projectId = await newProject();
    const id = await insertRecord(kind, projectId, archives, 'noop');
    const before = await imageOf(kind, id);
    const res = await invoke(op, projectId, id);
    expect(res.isError).toBeFalsy();
    expect((res as any).structuredContent.alreadyArchived).toBe(true);
    expect(await imageOf(kind, id)).toEqual(before);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a record that does not exist: today\'s not-found, no event', async () => {
    const projectId = await newProject();
    const id = randomUUID();
    const res = await invoke(op, projectId, id);
    expect(res.isError).toBe(true);
    expect((res as any).structuredContent).toEqual({ ok: false, found: false });
    expect(await eventRowsFor(id)).toHaveLength(0);
  });

  test('a forced append failure leaves archived_at as it was before the call', async () => {
    const projectId = await newProject();
    const id = await insertRecord(kind, projectId, !archives, 'append failure');
    const before = await imageOf(kind, id);
    failOpEventInsert = true;
    const res = await invoke(op, projectId, id);
    expect(res.isError).toBe(true);
    expect(await imageOf(kind, id)).toEqual(before);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });

  test('the pool-inside-unit-of-work count for the call is 0', async () => {
    const projectId = await newProject();
    const id = await insertRecord(kind, projectId, !archives, 'pool count');
    const before = guard.poolInsideUnitOfWorkCount();
    const res = await invoke(op, projectId, id);
    expect(res.isError).toBeFalsy();
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('a call with no CallContext still flips the row, writes no event, and moves the without-call counter by 1', async () => {
    const projectId = await newProject();
    const id = await insertRecord(kind, projectId, !archives, 'no call');
    const before = uow.archiveWithoutCallCount(op);
    const res = await invoke(op, projectId, id, null);
    expect(res.isError).toBeFalsy();
    expect((await imageOf(kind, id)).archived_at === null).toBe(!archives);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(uow.archiveWithoutCallCount(op) - before).toBe(1);
  });
});

describe('task_delete and the claim fence', () => {
  test('a delete refused by a live claim writes no change and no event, and answers held', async () => {
    const projectId = await newProject();
    const id = await insertRecord('task', projectId, false, 'fenced');
    await liveClaim(id);
    const before = await imageOf('task', id);
    const res = await invoke('task_delete', projectId, id);
    expect(res.isError).toBe(true);
    expect((res as any).structuredContent).toMatchObject({ ok: false, reason: 'held', taskId: id });
    expect(await imageOf('task', id)).toEqual(before);
    expect(await eventRowsFor(id)).toHaveLength(0);
    expect(timeline).not.toContain('COMMIT');
  });

  test('force:true overrides the fence: the task archives and exactly one event is written', async () => {
    const projectId = await newProject();
    const id = await insertRecord('task', projectId, false, 'forced');
    await liveClaim(id);
    const res = await invoke('task_delete', projectId, id, callFor(), { force: true });
    expect(res.isError).toBeFalsy();
    expect((await imageOf('task', id)).archived_at).not.toBeNull();
    const events = await eventRowsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ op_id: 'task_delete', target_type: 'task', target_id: id });
    expect(events[0].data).toEqual({ archived: true });
  });

  test('task_restore clears a stale claim in the same unit as the event', async () => {
    const projectId = await newProject();
    const id = await insertRecord('task', projectId, true, 'stale claim');
    await appDb.db.query(`UPDATE tasks SET claim_id = $2, claim_actor = 'gone', claim_expires_at = now() - interval '1 hour' WHERE id = $1`, [id, randomUUID()]);
    await invoke('task_restore', projectId, id);
    const row = (await appDb.db.query('SELECT archived_at, claim_id FROM tasks WHERE id = $1', [id])).rows[0];
    expect(row.archived_at).toBeNull();
    expect(row.claim_id).toBeNull();
    expect(await eventRowsFor(id)).toHaveLength(1);
  });
});

describe('archived records leave search and come back on restore, through the real ops', () => {
  const idsIn = (res: unknown): string => JSON.stringify(res);

  test('context: absent from context_search after context_delete, present again after context_restore', async () => {
    const projectId = await newProject();
    const id = await insertRecord('context', projectId, false, 'searchable');
    const search = () => ctxMod.contextRoutes.handleSearch({ projectId, tags: [`${marker}-tag`] }, ctx(callFor()));
    expect(idsIn(await search())).toContain(id);
    await invoke('context_delete', projectId, id);
    expect(idsIn(await search())).not.toContain(id);
    await invoke('context_restore', projectId, id);
    expect(idsIn(await search())).toContain(id);
  });

  test('decision: absent from decision_search after decision_delete, present again after decision_restore', async () => {
    const projectId = await newProject();
    const id = await insertRecord('decision', projectId, false, 'searchable');
    const search = () => decMod.decisionsRoutes.handleSearch({ projectId, query: marker }, ctx(callFor()));
    expect(idsIn(await search())).toContain(id);
    await invoke('decision_delete', projectId, id);
    expect(idsIn(await search())).not.toContain(id);
    await invoke('decision_restore', projectId, id);
    expect(idsIn(await search())).toContain(id);
  });

  test('task: absent from task search after task_delete, present again after task_restore', async () => {
    const projectId = await newProject();
    const id = await insertRecord('task', projectId, false, 'searchable');
    const search = async () =>
      (await taskHandlerMod.tasksHandler.searchTasks({ projectId, query: marker })).map((t) => t.id);
    expect(await search()).toContain(id);
    await invoke('task_delete', projectId, id);
    expect(await search()).not.toContain(id);
    await invoke('task_restore', projectId, id);
    expect(await search()).toContain(id);
  });
});
