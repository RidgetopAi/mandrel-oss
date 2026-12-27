/**
 * Punch-rules enforce hardening. Five gaps found by the operator's
 * Amp test on an enforce tenant, each proven here through the PUBLIC tool path
 * (validate -> route) against a real migrated Postgres:
 *   (1) evidence -> ready is legal (send a punch back after a merge-gate RED);
 *   (2) a status-only write is judged by the stage it implies (task_update + task_bulk_update);
 *   (3) the merge rule compares ACTORS (the authenticated writer), not declared roles;
 *   (4) verifying -> evidence needs a PASS verdict at the build sha;
 *   (5) a refused claim is an ERROR with a named code; ready / merged release the live claim.
 * Observe mode keeps APPLYING every one of these and REPORTS them.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { validateToolArguments } from '../middleware/validation.js';
import { PUNCH_RULES_CONFIG, type PunchRulesMode } from '../config/taskStageConfig.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';

const STAMP = Date.now();
let projectId: string;
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;
const SAVED_CLAIM = { ...TASK_CLAIM_CONFIG };
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

const build = (over: Record<string, any> = {}) => ({ sha: SHA, actor: 'alice', role: 'worker', ...over });
const verdict = (over: Record<string, any> = {}) => ({ result: 'PASS', sha: SHA, actor: 'bob', role: 'critic', ...over });
const DONE_WHEN = [{ text: 'it works', proof: 'src/x.ts', owner: 'lane' }];
const readyPunch = (extra: Record<string, any> = {}) => ({ doneWhen: DONE_WHEN, proofKind: 'test', ...extra });

async function makeTask(stage: string | null, punch: Record<string, any> | null, status?: string): Promise<string> {
  // an earlier change: null = a punch with no evidence (a no-punch task is rule-exempt; see punchNoPunchExemption test)
  const meta = { punch: { ...readyPunch(), ...(punch ?? {}) } };
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'hardening fuse', 'general', 'medium', COALESCE($3, 'todo'), $2, $4::jsonb) RETURNING id`,
    [projectId, stage, status ?? null, JSON.stringify(meta)]);
  return r.rows[0].id;
}
async function row(id: string) {
  return (await db.query(
    'SELECT stage, status, metadata, claim_id, claim_actor, claim_expires_at FROM tasks WHERE id = $1', [id])).rows[0];
}
function tool(name: string, args: any, ctx?: any): Promise<any> {
  return routeExecutor(name, validateToolArguments(name, { projectId, ...args }), ctx);
}
const update = (args: any, ctx?: any) => tool('task_update', args, ctx);
const setMode = (m: PunchRulesMode) => { PUNCH_RULES_CONFIG.mode = m; };

beforeAll(async () => {
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'enforce hardening') RETURNING id`, [`punch-hardening-${STAMP}`]);
  projectId = p.rows[0].id;
  TASK_CLAIM_CONFIG.enabled = true;
});
afterEach(() => { PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE; });
afterAll(async () => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM);
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('(1) evidence -> ready is a legal send-back', () => {
  test('enforce: succeeds and lands in ready', async () => {
    setMode('enforce');
    const id = await makeTask('evidence', { build: build(), verdict: verdict({ result: 'FAIL' }) });
    const r = await update({ taskId: id, stage: 'ready' });
    expect(r.isError).toBeFalsy();
    expect((await row(id)).stage).toBe('ready');
  });
});

describe('(2) a status-only write is judged by the stage it implies', () => {
  test('enforce: status:completed on a task with no build/verdict is refused with the merge-rule codes', async () => {
    setMode('enforce');
    const id = await makeTask('evidence', null);
    const viaStage = await update({ taskId: id, stage: 'merged' });
    const viaStatus = await update({ taskId: id, status: 'completed' });
    expect(viaStatus.isError).toBe(true);
    expect(viaStatus.structuredContent.code).toBe('PUNCH_MERGE_RULE_FAILED');
    expect(viaStatus.structuredContent.code).toBe(viaStage.structuredContent.code);
    expect(viaStatus.structuredContent.failures[0].failed.map((f: any) => f.check))
      .toEqual(viaStage.structuredContent.failures[0].failed.map((f: any) => f.check));
    const after = await row(id);
    expect(after.stage).toBe('evidence');
    expect(after.status).toBe('in_progress');
  });

  test('enforce: status:completed from a stage with no legal move to merged is an illegal-move refusal', async () => {
    setMode('enforce');
    const id = await makeTask('claimed', null, 'in_progress');
    const r = await update({ taskId: id, status: 'completed' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_STAGE_ILLEGAL_MOVE');
    expect((await row(id)).status).toBe('in_progress');
  });

  test('enforce: status:completed WITH good evidence still merges', async () => {
    setMode('enforce');
    const id = await makeTask('evidence', { build: build(), verdict: verdict() });
    const r = await update({ taskId: id, status: 'completed' });
    expect(r.isError).toBeFalsy();
    expect((await row(id)).stage).toBe('merged');
  });

  test('enforce: re-asserting the same status is not a move', async () => {
    setMode('enforce');
    const id = await makeTask('evidence', null);
    const r = await update({ taskId: id, status: 'in_progress', priority: 'high' });
    expect(r.isError).toBeFalsy();
  });

  test('enforce: task_bulk_update status:completed is refused too, whole call, nothing written', async () => {
    setMode('enforce');
    const bad = await makeTask('evidence', null);
    const r = await tool('task_bulk_update', { task_ids: [bad], status: 'completed' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_MERGE_RULE_FAILED');
    expect((await row(bad)).stage).toBe('evidence');
  });

  test('observe: status:completed is APPLIED and reported with a mergeRule block', async () => {
    setMode('observe');
    const id = await makeTask('evidence', null);
    const r = await update({ taskId: id, status: 'completed' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.mergeRule.failed.map((f: any) => f.check)).toContain('build-present');
    expect((await row(id)).stage).toBe('merged');
  });
});

describe('(3) the merge rule compares ACTORS, not declared roles', () => {
  test('enforce: build and verdict written by the same declared actor under different roles is refused', async () => {
    setMode('enforce');
    const id = await makeTask('evidence', { build: build({ actor: 'carol', role: 'worker' }), verdict: verdict({ actor: 'carol', role: 'critic' }) });
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.failures[0].failed.map((f: any) => f.check)).toContain('actor-differs');
    expect((await row(id)).stage).toBe('evidence');
  });

  test('enforce: the AUTHENTICATED actor overrides a payload-declared one (one agent cannot pose as two)', async () => {
    setMode('enforce');
    const id = await makeTask('verifying', null, 'in_progress');
    const ctx = { actor: 'carol/agent' };
    await update({ taskId: id, punch: { build: build({ actor: 'alice' }) } }, ctx);
    await update({ taskId: id, punch: { verdict: verdict({ actor: 'bob' }) } }, ctx);
    const stored = (await row(id)).metadata.punch;
    expect(stored.build.actor).toBe('carol/agent');
    expect(stored.verdict.actor).toBe('carol/agent');
    // an earlier change: the distinct-writer check now applies at EVIDENCE too, so one agent posing as two
    // is stopped on the move to evidence (it used to slip through and die at merge).
    const r = await update({ taskId: id, stage: 'evidence' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_EVIDENCE_RULE_FAILED');
    expect(r.structuredContent.failures[0].failed.map((f: any) => f.check)).toContain('actor-differs');
  });

  test('enforce: two different authenticated actors merge', async () => {
    setMode('enforce');
    const id = await makeTask('verifying', null, 'in_progress');
    await update({ taskId: id, punch: { build: build() } }, { actor: 'alice' });
    await update({ taskId: id, punch: { verdict: verdict() } }, { actor: 'bob' });
    await update({ taskId: id, stage: 'evidence' }, { actor: 'bob' });
    expect((await update({ taskId: id, stage: 'merged' }, { actor: 'bob' })).isError).toBeFalsy();
  });

  test('observe: same actor is APPLIED and reported as actor-differs', async () => {
    setMode('observe');
    const id = await makeTask('evidence', { build: build({ actor: 'carol' }), verdict: verdict({ actor: 'carol' }) });
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.mergeRule.failed.map((f: any) => f.check)).toEqual(['actor-differs']);
    expect((await row(id)).stage).toBe('merged');
  });
});

describe('(4) verifying -> evidence needs a PASS verdict at the build sha', () => {
  const cases: Array<[string, Record<string, any> | null, string]> = [
    ['no verdict', { build: build() }, 'verdict-present'],
    ['FAIL verdict', { build: build(), verdict: verdict({ result: 'FAIL' }) }, 'verdict-pass'],
    ['verdict at another sha', { build: build(), verdict: verdict({ sha: OTHER_SHA }) }, 'sha-match'],
    ['nothing at all', null, 'build-present'],
  ];
  test.each(cases)('enforce: refused — %s; row stays in verifying', async (_n, punch, check) => {
    setMode('enforce');
    const id = await makeTask('verifying', punch, 'in_progress');
    const r = await update({ taskId: id, stage: 'evidence' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_EVIDENCE_RULE_FAILED');
    expect(r.content[0].text).toContain('evidence rule');
    expect(r.structuredContent.failures[0].failed.map((f: any) => f.check)).toContain(check);
    expect((await row(id)).stage).toBe('verifying');
  });
  test('enforce: PASS at the build sha moves to evidence', async () => {
    setMode('enforce');
    const id = await makeTask('verifying', { build: build(), verdict: verdict() }, 'in_progress');
    expect((await update({ taskId: id, stage: 'evidence' })).isError).toBeFalsy();
    expect((await row(id)).stage).toBe('evidence');
  });
  test('enforce: a verdict supplied in the same call counts', async () => {
    setMode('enforce');
    const id = await makeTask('verifying', { build: build() }, 'in_progress');
    expect((await update({ taskId: id, stage: 'evidence', punch: { verdict: verdict() } })).isError).toBeFalsy();
  });
  test('observe: applied and reported', async () => {
    setMode('observe');
    const id = await makeTask('verifying', { build: build() }, 'in_progress');
    const r = await update({ taskId: id, stage: 'evidence' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.mergeRule.to).toBe('evidence');
    expect((await row(id)).stage).toBe('evidence');
  });
  test('off: applied, no block', async () => {
    setMode('off');
    const id = await makeTask('verifying', null, 'in_progress');
    const r = await update({ taskId: id, stage: 'evidence' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.mergeRule).toBeUndefined();
  });
});

describe('(5) claims: refusals are errors; ready / merged release the claim', () => {
  test('a claim on an already-claimed task is an ERROR with a named code', async () => {
    const id = await makeTask('ready', {});
    const first = await tool('task_claim', { taskId: id, actor: 'w1' });
    expect(first.isError).toBeFalsy();
    const second = await tool('task_claim', { taskId: id, actor: 'w2' });
    expect(second.isError).toBe(true);
    expect(second.structuredContent.ok).toBe(false);
    expect(second.structuredContent.code).toBe(TASK_CLAIM_CONFIG.refusalCodes.held);
    expect(second.structuredContent.code).toBe('TASK_CLAIM_HELD');
    expect(second.structuredContent.reason).toBe('held');
    expect(second.content[0].text).toContain('TASK_CLAIM_HELD');
  });

  async function claimed(stage: string, punch: Record<string, any> | null): Promise<{ id: string; claimId: string }> {
    const id = await makeTask(stage, punch);
    const c = await tool('task_claim', { taskId: id, actor: 'w1', allowedStatuses: ['todo', 'in_progress'] });
    expect(c.isError).toBeFalsy();
    return { id, claimId: c.structuredContent.claimId };
  }
  const live = async (id: string) => (await tool('task_details', { taskId: id })).structuredContent.task.claimLive;

  test('moving to ready releases the live claim (task details shows none)', async () => {
    setMode('enforce');
    const { id, claimId } = await claimed('ready', {});
    expect(await live(id)).toBe(true);
    // ready -> claimed is the legal route out, verifying -> evidence -> ready is the send-back.
    await update({ taskId: id, claimId, stage: 'claimed' });
    await update({ taskId: id, claimId, stage: 'verifying', punch: { build: build() } });
    await update({ taskId: id, claimId, stage: 'ready' });
    expect((await row(id)).stage).toBe('ready');
    expect(await live(id)).toBe(false);
    expect((await row(id)).claim_id).toBeNull();
  });

  test('moving to merged releases the live claim', async () => {
    setMode('enforce');
    const { id, claimId } = await claimed('evidence', { build: build(), verdict: verdict() });
    expect(await live(id)).toBe(true);
    const r = await update({ taskId: id, claimId, stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect(await live(id)).toBe(false);
    expect((await row(id)).claim_actor).toBeNull();
  });

  test('a stage move that is NOT ready/merged keeps the claim', async () => {
    const { id, claimId } = await claimed('ready', {});
    await update({ taskId: id, claimId, stage: 'claimed' });
    expect(await live(id)).toBe(true);
  });

  test('bulk move to merged releases the claim on a row whose lease lapsed', async () => {
    setMode('observe');
    const { id } = await claimed('evidence', { build: build(), verdict: verdict() });
    await db.query(`UPDATE tasks SET claim_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    const r = await tool('task_bulk_update', { task_ids: [id], stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect((await row(id)).claim_id).toBeNull();
  });
});
