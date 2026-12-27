/**
 * the two side doors around the punch stage rules.
 *   (1) task_create must not land a punch at completed / merged / evidence (stage, or a status
 *       that implies one); only draft or ready (ready still needs a complete punch).
 *   (2) task_claim must not move a DRAFT punch straight to claimed, skipping ready.
 * Enforce refuses with a named code and writes nothing; observe accepts and reports; a task with
 * no punch stays exempt. Proven through the public tool path against a real migrated Postgres.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { validateToolArguments } from '../middleware/validation.js';
import { PUNCH_RULES_CONFIG } from '../config/taskStageConfig.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';

const STAMP = Date.now();
let projectId: string;
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;
const SAVED_CLAIM = { ...TASK_CLAIM_CONFIG };
const CODE = 'PUNCH_ENTRY_STAGE_ILLEGAL';

const tool = (name: string, args: any): Promise<any> =>
  routeExecutor(name, validateToolArguments(name, { projectId, ...args }));
const COMPLETE_PUNCH = { doneWhen: [{ text: 'it works', owner: 'human' }], proofKind: 'test' };
const countTitle = async (t: string) =>
  Number((await db.query('SELECT count(*) FROM tasks WHERE project_id = $1 AND title = $2', [projectId, t])).rows[0].count);
const row = async (id: string) =>
  (await db.query('SELECT status, stage, claim_id, claim_expires_at FROM tasks WHERE id = $1', [id])).rows[0];
async function makePunch(stage: string, punch: Record<string, any> = COMPLETE_PUNCH): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, stage, metadata)
     VALUES ($1, 'side door claim fuse', 'general', 'medium', $2, $3::jsonb) RETURNING id`,
    [projectId, stage, JSON.stringify({ punch })]);
  return r.rows[0].id;
}

beforeAll(async () => {
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'punch side doors') RETURNING id`, [`side-doors-${STAMP}`]);
  projectId = p.rows[0].id;
  TASK_CLAIM_CONFIG.enabled = true;
  PUNCH_RULES_CONFIG.mode = 'enforce';
});
afterEach(() => { PUNCH_RULES_CONFIG.mode = 'enforce'; });
afterAll(async () => {
  PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE;
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM);
  await db.query('DELETE FROM task_claim_events WHERE project_id = $1', [projectId]).catch(() => {});
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('(1) task_create of a punch — enforce', () => {
  test.each(['claimed', 'verifying', 'evidence', 'merged', 'deployed'])('stage %s is refused, nothing written', async (stage) => {
    const title = `create-at-${stage}-${STAMP}`;
    const r = await tool('task_create', { title, stage, punch: COMPLETE_PUNCH });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe(CODE);
    expect(await countTitle(title)).toBe(0);
  });

  test.each(['completed', 'in_progress'])('status %s (implies merged / claimed) on a punch is refused, nothing written', async (status) => {
    const title = `create-status-${status}-${STAMP}`;
    const r = await tool('task_create', { title, status, punch: COMPLETE_PUNCH });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe(CODE);
    expect(await countTitle(title)).toBe(0);
  });

  test('a punch created at draft and at ready (complete) succeeds', async () => {
    const d = await tool('task_create', { title: `create-draft-${STAMP}`, stage: 'draft', punch: COMPLETE_PUNCH });
    expect(d.isError).toBeFalsy();
    const rd = await tool('task_create', { title: `create-ready-${STAMP}`, stage: 'ready', punch: COMPLETE_PUNCH });
    expect(rd.isError).toBeFalsy();
    expect((await row(rd.structuredContent.task.id)).stage).toBe('ready');
  });

  test('ready with an INCOMPLETE punch is still refused (PUNCH_INCOMPLETE)', async () => {
    const r = await tool('task_create', { title: `create-ready-bad-${STAMP}`, stage: 'ready', punch: { proofKind: 'test' } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_INCOMPLETE');
  });

  test('a task with NO punch is exempt (create at completed succeeds)', async () => {
    const r = await tool('task_create', { title: `create-nopunch-${STAMP}`, status: 'completed' });
    expect(r.isError).toBeFalsy();
  });
});

describe('(1) task_create of a punch — observe / off', () => {
  test('observe accepts the create at merged and REPORTS it', async () => {
    PUNCH_RULES_CONFIG.mode = 'observe';
    const title = `create-observe-${STAMP}`;
    const r = await tool('task_create', { title, stage: 'merged', punch: COMPLETE_PUNCH });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.task.entryRule).toMatchObject({ tool: 'task_create', to: 'merged', legal: false });
    expect(await countTitle(title)).toBe(1);
  });

  test('off is unchanged: accepted, no report', async () => {
    PUNCH_RULES_CONFIG.mode = 'off';
    const r = await tool('task_create', { title: `create-off-${STAMP}`, stage: 'merged', punch: COMPLETE_PUNCH });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.task.entryRule).toBeUndefined();
  });
});

describe('(2) task_claim of a draft punch', () => {
  test('enforce: refused with a named code, task unchanged (still draft, no live claim)', async () => {
    const id = await makePunch('draft');
    const r = await tool('task_claim', { taskId: id, actor: 'worker', allowedStatuses: ['todo', 'in_progress'] });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe(CODE);
    const after = await row(id);
    expect(after.stage).toBe('draft');
    expect(after.claim_id).toBeNull();
    expect(after.status).toBe('todo');
  });

  test('enforce: a claim on a READY punch still succeeds', async () => {
    const id = await makePunch('ready');
    const r = await tool('task_claim', { taskId: id, actor: 'worker', allowedStatuses: ['todo', 'in_progress'] });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.claimed).toBe(true);
    expect((await row(id)).stage).toBe('claimed');
  });

  test('enforce: a draft task with NO punch is exempt and claims', async () => {
    const r0 = await tool('task_create', { title: `claim-nopunch-${STAMP}` });
    const r = await tool('task_claim', { taskId: r0.structuredContent.task.id, actor: 'worker', allowedStatuses: ['todo', 'in_progress'] });
    expect(r.isError).toBeFalsy();
  });

  test('observe: the draft claim is accepted and REPORTED', async () => {
    PUNCH_RULES_CONFIG.mode = 'observe';
    const id = await makePunch('draft');
    const r = await tool('task_claim', { taskId: id, actor: 'worker', allowedStatuses: ['todo', 'in_progress'] });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.entryRule).toMatchObject({ tool: 'task_claim', from: 'draft', to: 'claimed', legal: false });
    expect((await row(id)).stage).toBe('claimed');
  });
});
