/**
 * task_claim, task_renew and task_release run on the unit of work at READ COMMITTED, driven through the real
 * route handlers with a CallContext against the run database (op_events exists, migration 129):
 *   - a won claim: exactly one op_events row (op_id task_claim, target the task); a re-entry too;
 *   - a lost claim, a refused renew, a refused release: none (and the task is untouched);
 *   - a renew: none ('meaningful-change': a lease extension is bookkeeping), though the lease moves;
 *   - a release: one row (op_id task_release);
 *   - the recording pool shows the claim unit's BEGIN carries READ COMMITTED, and the op_events INSERT is
 *     the unit's last statement before COMMIT;
 *   - a failed op_events append rolls the claim back.
 * To witness statement order the test wraps the clients the process pool hands out (a spy on `db.connect`).
 * Every row assertion filters by this test's own task ids. Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or
 * CLAIMUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('CLAIMUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let taskMod: typeof import('../routes/tasks.routes.js');
let claimCfg: typeof import('../config/claimConfig.js');
let stageCfg: typeof import('../config/taskStageConfig.js');
let savedClaimCfg: Record<string, unknown>;
let savedRulesCfg: Record<string, unknown>;
let instancePrincipalId: string;

const projectIds: string[] = [];
const marker = `claimuow${randomUUID().replace(/-/g, '').slice(0, 12)}`;

let timeline: string[] = [];
let failOpEventInsert = false;
const restores: Array<() => void> = [];
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

function installRecorder(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const spy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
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
      c.query = orig;
      return origRelease(e);
    };
    return c;
  }) as any);
  restores.push(() => spy.mockRestore());
}

async function newProject(): Promise<string> {
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`claimuow-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(id);
  return id;
}

async function newTask(projectId: string, status = 'todo'): Promise<string> {
  // An INSERT normalises the status to 'todo'; the status under test is set by an UPDATE.
  const id = (await appDb.db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, progress, tags)
     VALUES ($1, $2, 'general', 'medium', 'todo', 'draft', 0, ARRAY[$3]) RETURNING id`,
    [projectId, `${marker} task`, `${marker}-tag`])).rows[0].id as string;
  if (status !== 'todo') await appDb.db.query('UPDATE tasks SET status = $2 WHERE id = $1', [id, status]);
  return id;
}

const callFor = () =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-claimuow' } },
    { status: 'resolved', id: instancePrincipalId, kind: 'service', handle: 'instance', role: 'service' }
  );
const ctx = () => ({ connectionId: 'conn-claimuow', actor: 'declared-actor', call: callFor() });

const claim = (projectId: string, taskId: string, extra: Record<string, unknown> = {}) =>
  taskMod.tasksRoutes.handleClaim({ projectId, taskId, ...extra }, ctx());
const renew = (projectId: string, taskId: string, claimId: string) =>
  taskMod.tasksRoutes.handleRenew({ projectId, taskId, claimId }, ctx());
const release = (projectId: string, taskId: string, claimId: string) =>
  taskMod.tasksRoutes.handleRelease({ projectId, taskId, claimId }, ctx());

const eventRows = async (taskId: string) =>
  (await appDb.db.query('SELECT * FROM op_events WHERE target_id = $1 ORDER BY seq', [taskId])).rows;
const claimEventTypes = async (taskId: string) =>
  (await appDb.db.query('SELECT event_type FROM task_claim_events WHERE task_id = $1 ORDER BY occurred_at, id', [taskId])).rows.map((r) => r.event_type);
const taskRow = async (taskId: string) =>
  (await appDb.db.query('SELECT status, claim_id::text AS claim_id, claim_expires_at, version FROM tasks WHERE id = $1', [taskId])).rows[0];

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  claimCfg = await import('../config/claimConfig.js');
  stageCfg = await import('../config/taskStageConfig.js');
  taskMod = await import('../routes/tasks.routes.js');
  savedClaimCfg = { ...claimCfg.TASK_CLAIM_CONFIG };
  savedRulesCfg = { ...stageCfg.PUNCH_RULES_CONFIG };
  Object.assign(claimCfg.TASK_CLAIM_CONFIG, { enabled: true });
  Object.assign(stageCfg.PUNCH_RULES_CONFIG, { mode: 'off' });
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    Object.assign(claimCfg.TASK_CLAIM_CONFIG, savedClaimCfg);
    Object.assign(stageCfg.PUNCH_RULES_CONFIG, savedRulesCfg);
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
  installRecorder();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('task_claim', () => {
  test('a won claim: exactly one op_events row, target the task, who, data; claim unit BEGIN is READ COMMITTED', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId);
    const res = await claim(projectId, taskId);
    expect(res.isError).toBeFalsy();
    const events = await eventRows(taskId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'task_claim', effect: 'write', outcome: 'ok', target_type: 'task', target_id: taskId,
      project_id: projectId, principal_id: instancePrincipalId, actor: 'declared-actor', entry: 'mcp',
    });
    expect(events[0].data).toEqual({ outcome: 'won', claim_event_type: 'claim_won' });
    expect(JSON.stringify(events[0])).not.toContain((await taskRow(taskId)).claim_id);
    expect(await claimEventTypes(taskId)).toEqual(['claim_won']);

    // The unit's BEGIN carries the isolation level; the op_events INSERT is the last statement before COMMIT.
    const begin = timeline.find((s) => s.startsWith('BEGIN'));
    expect(begin).toBe('BEGIN ISOLATION LEVEL READ COMMITTED');
    expect(timeline.filter((s) => s.startsWith('BEGIN'))).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED']);
    const iClaim = timeline.findIndex((s) => /UPDATE tasks\s+SET claim_id/.test(s));
    const iWinner = timeline.findIndex((s) => s.includes('INSERT INTO task_claim_events'));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iClaim).toBeGreaterThan(timeline.indexOf(begin!));
    expect(iWinner).toBeGreaterThan(iClaim);
    expect(iEv).toBeGreaterThan(iWinner);
    expect(iCommit).toBeGreaterThan(iEv);
    expect(timeline.slice(iEv + 1)).toEqual(['COMMIT']);
  });

  test('a re-entry (same token) is a won claim: one more op_events row with claim_reentered', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId);
    await claim(projectId, taskId);
    const claimId = (await taskRow(taskId)).claim_id;
    const res = await claim(projectId, taskId, { claimId });
    expect(res.isError).toBeFalsy();
    const events = await eventRows(taskId);
    expect(events.map((e) => e.data.claim_event_type)).toEqual(['claim_won', 'claim_reentered']);
  });

  test('a lost claim: no op_events row, task untouched, the loser claim event is still written', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId);
    await claim(projectId, taskId);
    const before = await taskRow(taskId);
    const lost = await claim(projectId, taskId);
    expect(lost.isError).toBe(true);
    expect(await eventRows(taskId)).toHaveLength(1); // the first claim's only
    expect(await taskRow(taskId)).toEqual(before);
    expect(await claimEventTypes(taskId)).toEqual(['claim_won', 'claim_rejected']);
  });

  test('a rejected claim (wrong status): no op_events row', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId, 'completed');
    const res = await claim(projectId, taskId);
    expect(res.isError).toBe(true);
    expect(await eventRows(taskId)).toHaveLength(0);
    expect(await claimEventTypes(taskId)).toEqual(['claim_rejected']);
  });

  test('a failed op_events append rolls the claim back (strict)', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId);
    failOpEventInsert = true;
    const res = await claim(projectId, taskId);
    expect(res.isError).toBe(true);
    const row = await taskRow(taskId);
    expect(row.claim_id).toBeNull();
    expect(row.status).toBe('todo');
    expect(await eventRows(taskId)).toHaveLength(0);
    expect(await claimEventTypes(taskId)).toEqual([]);
  });
});

describe('task_renew', () => {
  test('a renew appends no op_events row and takes no commit-order lock, yet the lease moves', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId);
    await claim(projectId, taskId);
    const claimId = (await taskRow(taskId)).claim_id;
    const before = await taskRow(taskId);
    timeline = [];
    const res = await renew(projectId, taskId, claimId);
    expect(res.isError).toBeFalsy();
    expect(await eventRows(taskId)).toHaveLength(1); // the claim's, not the renew's
    expect(timeline.some((s) => s.includes('op_events') || s.includes('pg_advisory'))).toBe(false);
    expect(timeline.filter((s) => s.startsWith('BEGIN'))).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED']);
    expect(new Date((await taskRow(taskId)).claim_expires_at).getTime()).toBeGreaterThanOrEqual(new Date(before.claim_expires_at).getTime());
    expect(await claimEventTypes(taskId)).toEqual(['claim_won', 'claim_renewed']);
  });

  test('a refused renew (wrong token): no op_events row', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId);
    await claim(projectId, taskId);
    const res = await renew(projectId, taskId, randomUUID());
    expect(res.isError).toBe(true);
    expect(await eventRows(taskId)).toHaveLength(1);
    expect(await claimEventTypes(taskId)).toEqual(['claim_won', 'renew_rejected']);
  });
});

describe('task_release', () => {
  test('a release: exactly one op_events row (op_id task_release), the claim is cleared', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId);
    await claim(projectId, taskId);
    const claimId = (await taskRow(taskId)).claim_id;
    timeline = [];
    const res = await release(projectId, taskId, claimId);
    expect(res.isError).toBeFalsy();
    const events = (await eventRows(taskId)).filter((e) => e.op_id === 'task_release');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ target_type: 'task', target_id: taskId, project_id: projectId, actor: 'declared-actor', outcome: 'ok' });
    expect(events[0].data).toEqual({ outcome: 'ok', claim_event_type: 'claim_released' });
    expect((await taskRow(taskId)).claim_id).toBeNull();
    expect(timeline.find((s) => s.startsWith('BEGIN'))).toBe('BEGIN ISOLATION LEVEL READ COMMITTED');
    expect(await claimEventTypes(taskId)).toEqual(['claim_won', 'claim_released']);
  });

  test('a refused release (token no longer held): no op_events row', async () => {
    const projectId = await newProject();
    const taskId = await newTask(projectId);
    await claim(projectId, taskId);
    const claimId = (await taskRow(taskId)).claim_id;
    await release(projectId, taskId, claimId);
    const res = await release(projectId, taskId, claimId);
    expect(res.isError).toBe(true);
    expect((await eventRows(taskId)).filter((e) => e.op_id === 'task_release')).toHaveLength(1);
    expect(await claimEventTypes(taskId)).toEqual(['claim_won', 'claim_released', 'release_rejected']);
  });
});
