/**
 * decision_record and task_create run on the unit of work, strict, against the RUN database
 * (op_events exists, migration 129). Each op is driven through its real route handler with a
 * CallContext, exactly as context_store is in contextStoreUow.integration.test.ts.
 *
 * The embedder is a recording fake; the database is real. To witness statement order and to force an
 * op_events append failure, the test wraps the clients the process pool hands out (a spy on
 * `db.connect`). No production test seam exists. Every row assertion filters by this test's own title
 * marker or target ids; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or DTUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('DTUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let decisionsMod: typeof import('../routes/decisions.routes.js');
let tasksMod: typeof import('../routes/tasks.routes.js');
let embedding: typeof import('../services/embedding.js');
let embeddingConfig: typeof import('../config/embeddingConfig.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let decisionSvc: typeof import('../services/decisionRecordUow.js');
let taskSvc: typeof import('../services/taskCreateUow.js');
let instancePrincipalId: string;

const projectIds: string[] = [];
const marker = `dtuow-${randomUUID()}`;

/** Every statement the process pool's clients sent, plus the embedder's start/end, in order. */
let timeline: string[] = [];
let failOpEventInsert = false;
let embedMode: 'ok' | 'fail' = 'ok';
/** Every vector the recording embedder returned, in order. */
let returnedVectors: number[][] = [];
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
    const v = Array.from({ length: dims }, (_, i) => Math.sin(i + 1) / 40);
    returnedVectors.push(v);
    return { embedding: v, model: 'fake', dimensions: dims };
  }) as any);
  restores.push(() => embedSpy.mockRestore());
}

async function newProject(): Promise<string> {
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`dtuow-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(id);
  return id;
}

const callFor = (principalId = instancePrincipalId) =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-dtuow' } },
    { status: 'resolved', id: principalId, kind: 'service', handle: 'instance', role: 'service' }
  );

const eventRowsFor = async (id: string) => (await appDb.db.query('SELECT * FROM op_events WHERE target_id = $1 ORDER BY seq', [id])).rows;
const embedCol = () => embeddingConfig.activeEmbeddingColumn();

/** The record id out of a create response's text ("ID: <uuid>"). */
const idOf = (res: any): string => {
  const m = /^ID: ([0-9a-f-]{36})$/m.exec(res.content[0].text);
  if (!m) throw new Error(`no ID line in: ${res.content[0].text}`);
  return m[1];
};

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
  decisionSvc = await import('../services/decisionRecordUow.js');
  taskSvc = await import('../services/taskCreateUow.js');
  decisionsMod = await import('../routes/decisions.routes.js');
  tasksMod = await import('../routes/tasks.routes.js');
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM technical_decisions WHERE project_id = ANY($1::uuid[])', [projectIds]);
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
  returnedVectors = [];
  failOpEventInsert = false;
  embedMode = 'ok';
  installRecorders();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

const decisionArgs = (projectId: string, title: string) => ({
  projectId,
  decisionType: 'architecture',
  title,
  description: `${marker} description text`,
  rationale: `${marker} rationale text`,
  impactLevel: 'medium',
});
const recordDecision = (projectId: string, title: string, call: ReturnType<typeof callFor> | null = callFor()) =>
  decisionsMod.decisionsRoutes.handleRecord(decisionArgs(projectId, title), { connectionId: 'conn-dtuow', call: call ?? undefined });
const createTask = (projectId: string, title: string, call: ReturnType<typeof callFor> | null = callFor()) =>
  tasksMod.tasksRoutes.handleCreate(
    { projectId, title, description: `${marker} task description text`, type: 'feature' },
    { connectionId: 'conn-dtuow', actor: 'declared-actor', call: call ?? undefined }
  );

const decisionRows = async (title: string) =>
  (await appDb.db.query(`SELECT id, ${embedCol()}::text AS vec FROM technical_decisions WHERE title = $1`, [title])).rows;
const taskRows = async (title: string) =>
  (await appDb.db.query(`SELECT id, ${embedCol()}::text AS vec FROM tasks WHERE title = $1`, [title])).rows;

const OPS = [
  {
    name: 'decision_record',
    opId: 'decision_record',
    targetType: 'decision',
    run: recordDecision,
    rows: decisionRows,
    data: { decision_type: 'architecture', embedded: true },
    dataNoEmbed: { decision_type: 'architecture', embedded: false },
    withoutCall: () => decisionSvc.decisionRecordWithoutCallCount(),
    failure: /Decision recording failed|failed/i,
  },
  {
    name: 'task_create',
    opId: 'task_create',
    targetType: 'task',
    run: createTask,
    rows: taskRows,
    data: { type: 'feature', stage: 'draft', embedded: true },
    dataNoEmbed: { type: 'feature', stage: 'draft', embedded: false },
    withoutCall: () => taskSvc.taskCreateWithoutCallCount(),
    failure: /failed|error/i,
  },
] as const;

describe.each(OPS)('$name', (op) => {
  test('(1) exactly one op_events row: op_id, target, principal, actor, request id; data carries no prose', async () => {
    const projectId = await newProject();
    const title = `${marker} ${op.name} event row`;
    const call = callFor();
    const res = await op.run(projectId, title, call);
    expect(res.isError).toBeFalsy();
    const id = idOf(res);
    const events = await eventRowsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: op.opId,
      effect: 'write',
      outcome: 'ok',
      target_type: op.targetType,
      target_id: id,
      project_id: projectId,
      principal_id: instancePrincipalId,
      actor: 'declared-actor',
      request_id: call.requestId,
      entry: 'mcp',
    });
    expect(events[0].data).toEqual(op.data);
    const serialized = JSON.stringify(events[0].data);
    for (const prose of [title, 'description text', 'rationale text']) expect(serialized).not.toContain(prose);
    // the unit's statements, in order: BEGIN, row INSERT, op_events INSERT, COMMIT
    const table = op.name === 'decision_record' ? 'technical_decisions' : 'tasks';
    const iBegin = timeline.indexOf('BEGIN');
    const iRow = timeline.findIndex((s) => s.includes(`INSERT INTO ${table}`));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iRow).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iRow);
    expect(iCommit).toBeGreaterThan(iEv);
  });

  test('(2) a forced op_events append failure leaves NO row and the call returns an error', async () => {
    const projectId = await newProject();
    const title = `${marker} ${op.name} append failure`;
    failOpEventInsert = true;
    const res = await op.run(projectId, title);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(op.failure);
    expect(await op.rows(title)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });

  test('(3) an embedder failure still stores the row with a NULL vector, and its event', async () => {
    const projectId = await newProject();
    const title = `${marker} ${op.name} embedder down`;
    embedMode = 'fail';
    const res = await op.run(projectId, title);
    expect(res.isError).toBeFalsy();
    const rows = await op.rows(title);
    expect(rows).toHaveLength(1);
    expect(rows[0].vec).toBeNull();
    const events = await eventRowsFor(rows[0].id);
    expect(events).toHaveLength(1);
    expect(events[0].data).toEqual(op.dataNoEmbed);
  });

  test('(4) the embedder call resolves before BEGIN is sent', async () => {
    const projectId = await newProject();
    await op.run(projectId, `${marker} ${op.name} order witness`);
    const iEnd = timeline.lastIndexOf('embed:end');
    const iBegin = timeline.indexOf('BEGIN');
    expect(timeline.filter((s) => s === 'embed:start')).toHaveLength(1);
    expect(iEnd).toBeGreaterThanOrEqual(0);
    expect(iBegin).toBeGreaterThan(iEnd);
  });

  test('(5) the pool-inside-unit-of-work count for the call is 0', async () => {
    const projectId = await newProject();
    const before = guard.poolInsideUnitOfWorkCount();
    await op.run(projectId, `${marker} ${op.name} pool count`);
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('(6) a call with no CallContext writes the row, no event, and moves the without-call counter by 1', async () => {
    const projectId = await newProject();
    const title = `${marker} ${op.name} no call`;
    const before = op.withoutCall();
    const res = await op.run(projectId, title, null);
    expect(res.isError).toBeFalsy();
    expect(await eventRowsFor(idOf(res))).toHaveLength(0);
    expect(await op.rows(title)).toHaveLength(1);
    expect(op.withoutCall()).toBe(before + 1);
  });

  test('the stored vector equals the vector the recording embedder returned', async () => {
    const projectId = await newProject();
    const title = `${marker} ${op.name} vector`;
    await op.run(projectId, title);
    expect(returnedVectors).toHaveLength(1);
    const rows = await op.rows(title);
    const stored = (rows[0].vec as string).slice(1, -1).split(',').map(Number);
    expect(stored).toHaveLength(returnedVectors[0].length);
    stored.forEach((x, i) => expect(x).toBeCloseTo(returnedVectors[0][i], 6));
  });
});

/** Mask the ids and the per-run project name; everything else in the response text is compared verbatim. */
const mask = (text: string | undefined): string =>
  (text ?? '')
    .replace(new RegExp(`${marker} `, 'g'), '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>')
    .replace(/dtuow-proj-<UUID>/g, '<PROJECT>')
    .replace(/\b[0-9a-f]{8}\b/g, '<ID8>');

const TAIL = [
  'https://command.test.invalid/r/<ID8>',
  'Branch OPENED on this record (<ID8>) — your following writes attach to it automatically. branch_close to step off; branch_open <id> to move.',
  'Positional notes:',
  '   - not on a branch — branch_open <name> (or branch_open <id>) to put this work on one',
  "Project: '<PROJECT>' (<ID8>)",
];

describe('the response text equals origin/main (ids, timestamps and the per-run project name masked)', () => {
  test('decision_record', async () => {
    const projectId = await newProject();
    const res = await recordDecision(projectId, `${marker} Response shape`);
    expect(mask(res.content[0].text).split('\n')).toEqual([
      'Technical decision recorded! "Response shape"',
      'Type: architecture | Impact: medium',
      'ID: <UUID>',
      ...TAIL,
    ]);
  });

  test('task_create', async () => {
    const projectId = await newProject();
    const res = await createTask(projectId, `${marker} Response shape`);
    expect(mask(res.content[0].text).split('\n')).toEqual([
      'Task created successfully! "Response shape"',
      'Type: feature | Priority: medium | Status: todo',
      'ID: <UUID>',
      ...TAIL,
    ]);
  });
});
