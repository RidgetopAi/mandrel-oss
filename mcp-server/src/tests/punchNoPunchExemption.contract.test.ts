/**
 * under enforce, a task with NO punch (no metadata.punch) is
 * exempt from the stage / evidence / merge rules, so the coordinator's ordinary work items can
 * go todo -> in_progress -> completed. Proven through the public tool path against a real
 * migrated Postgres. The exemption must not leak: punch tasks keep every refusal, and the claim
 * fence still applies to a non-punch task.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { validateToolArguments } from '../middleware/validation.js';
import { PUNCH_RULES_CONFIG, taskHasPunch } from '../config/taskStageConfig.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';

const STAMP = Date.now();
let projectId: string;
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;
const SAVED_CLAIM = { ...TASK_CLAIM_CONFIG };

async function makeTask(opts: { punch?: Record<string, any>; stage?: string | null; status?: string } = {}): Promise<string> {
  const meta = opts.punch ? { punch: opts.punch } : {};
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'no-punch exemption fuse', 'general', 'medium', $2, $3, $4::jsonb) RETURNING id`,
    [projectId, opts.status ?? 'todo', opts.stage ?? null, JSON.stringify(meta)]);
  return r.rows[0].id;
}
const row = async (id: string) => (await db.query('SELECT status, stage FROM tasks WHERE id = $1', [id])).rows[0];
const tool = (name: string, args: any, ctx?: any): Promise<any> =>
  routeExecutor(name, validateToolArguments(name, { projectId, ...args }), ctx);
const update = (args: any, ctx?: any) => tool('task_update', args, ctx);

beforeAll(async () => {
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'no-punch exemption') RETURNING id`, [`no-punch-${STAMP}`]);
  projectId = p.rows[0].id;
  TASK_CLAIM_CONFIG.enabled = true;
  PUNCH_RULES_CONFIG.mode = 'enforce';
});
afterEach(() => { PUNCH_RULES_CONFIG.mode = 'enforce'; });
afterAll(async () => {
  PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE;
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM);
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('taskHasPunch — the one definition of "has a punch"', () => {
  test.each([
    [undefined, false], [null, false], [{}, false], [{ punch: null }, false], [{ punch: 'x' }, false],
    [{ punch: [] }, false], [{ other: 1 }, false], [{ punch: {} }, true], [{ punch: { doneWhen: [] } }, true],
  ])('%j -> %s', (meta, expected) => { expect(taskHasPunch(meta)).toBe(expected); });
});

describe('(1) a no-punch task reaches completed under enforce', () => {
  test('todo -> in_progress -> completed, no claim', async () => {
    const id = await makeTask();
    expect((await update({ taskId: id, status: 'in_progress' })).isError).toBeFalsy();
    const r = await update({ taskId: id, status: 'completed' });
    expect(r.isError).toBeFalsy();
    expect((await row(id)).status).toBe('completed');
  });

  test('todo -> in_progress -> completed, claim held by the writer', async () => {
    const id = await makeTask();
    const c = await tool('task_claim', { taskId: id, actor: 'coord', allowedStatuses: ['todo', 'in_progress'] });
    expect(c.isError).toBeFalsy();
    const claimId = c.structuredContent.claimId;
    expect((await update({ taskId: id, claimId, status: 'in_progress' })).isError).toBeFalsy();
    const r = await update({ taskId: id, claimId, status: 'completed' });
    expect(r.isError).toBeFalsy();
    expect((await row(id)).status).toBe('completed');
  });

  test('task_bulk_update status:completed on no-punch tasks succeeds', async () => {
    const a = await makeTask({ status: 'in_progress' });
    const b = await makeTask({ status: 'in_progress' });
    const r = await tool('task_bulk_update', { task_ids: [a, b], status: 'completed' });
    expect(r.isError).toBeFalsy();
    expect((await row(a)).status).toBe('completed');
    expect((await row(b)).status).toBe('completed');
  });
});

describe('(2) the exemption does not leak', () => {
  test('a punch task claimed -> completed with no verdict is still refused', async () => {
    const id = await makeTask({ punch: {}, stage: 'claimed', status: 'in_progress' });
    const r = await update({ taskId: id, status: 'completed' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_STAGE_ILLEGAL_MOVE');
    expect((await row(id)).status).toBe('in_progress');
  });

  test('a punch task evidence -> completed with no build/verdict is still refused (merge rule)', async () => {
    const id = await makeTask({ punch: {}, stage: 'evidence', status: 'in_progress' });
    const r = await update({ taskId: id, status: 'completed' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_MERGE_RULE_FAILED');
  });

  test('bulk: a punch task is still refused, whole call', async () => {
    const plain = await makeTask({ status: 'in_progress' });
    const punchy = await makeTask({ punch: {}, stage: 'claimed', status: 'in_progress' });
    const r = await tool('task_bulk_update', { task_ids: [plain, punchy], status: 'completed' });
    expect(r.isError).toBe(true);
    expect((await row(plain)).status).toBe('in_progress');
  });

  test('a write that introduces a punch is judged as a punch task', async () => {
    const id = await makeTask({ stage: 'claimed', status: 'in_progress' });
    const r = await update({ taskId: id, status: 'completed', punch: { proofKind: 'test' } });
    expect(r.isError).toBe(true);
  });

  test('a non-punch task still respects the claim fence: wrong claimId refused', async () => {
    const id = await makeTask();
    const c = await tool('task_claim', { taskId: id, actor: 'coord', allowedStatuses: ['todo', 'in_progress'] });
    expect(c.isError).toBeFalsy();
    const wrong = await update({ taskId: id, claimId: '00000000-0000-4000-8000-000000000000', status: 'completed' });
    expect(wrong.isError).toBe(true);
    expect((await row(id)).status).not.toBe('completed');
    const none = await update({ taskId: id, status: 'completed' });
    expect(none.isError).toBe(true);
  });

  test('a non-punch task: a released claimId is refused', async () => {
    const id = await makeTask();
    const c = await tool('task_claim', { taskId: id, actor: 'coord', allowedStatuses: ['todo', 'in_progress'] });
    const claimId = c.structuredContent.claimId;
    await db.query('UPDATE tasks SET claim_id = NULL, claim_actor = NULL, claim_expires_at = NULL WHERE id = $1', [id]);
    const r = await update({ taskId: id, claimId, status: 'completed' });
    expect(r.isError).toBe(true);
    expect((await row(id)).status).not.toBe('completed');
  });
});
