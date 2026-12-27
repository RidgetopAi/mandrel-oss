/**
 * Enforce correctness — Amp test #4. Real Postgres, shipped
 * route handlers, the real scoped-token ambient (runWithProjectScope).
 *   (1) releasing a claim on a punch at `claimed` returns it to `ready` (target named in config);
 *       a release at any later stage, or of a non-punch task, leaves the stage alone.
 *   (2) under enforce, force:true does NOT bypass the claim fence for a role-scoped token: the
 *       non-holder write is refused with the fence's named code, force or not. A FULL non-scoped
 *       caller may still force (audited). Outside enforce force is unchanged.
 *   (3) the evidence rule's refusal has its own code, distinct from the merge rule's.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { validateToolArguments } from '../middleware/validation.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';
import { PUNCH_RULES_CONFIG, type PunchRulesMode } from '../config/taskStageConfig.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import {
  PUNCH_EVIDENCE_RULE_CODE, PUNCH_MERGE_RULE_CODE, PUNCH_RULE_REFUSAL_CODES, PunchMergeRuleError,
} from '../config/punchMergeRuleConfig.js';

const STAMP = Date.now();
let projectId: string;
const SAVED_CLAIM = { ...TASK_CLAIM_CONFIG };
const SAVED_MODE = PUNCH_RULES_CONFIG.mode;
const setMode = (m: PunchRulesMode) => { PUNCH_RULES_CONFIG.mode = m; };

const PUNCH = { doneWhen: [{ text: 'x', owner: 'human' }], proofKind: 'test' };

async function makeTask(stage: string, punch: Record<string, any> | null = PUNCH): Promise<string> {
  const status = stage === 'draft' || stage === 'ready' ? 'todo' : 'in_progress';
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'an earlier change probe', 'general', 'medium', $2, $3, $4::jsonb) RETURNING id`,
    [projectId, status, stage, JSON.stringify(punch ? { punch } : {})]);
  return r.rows[0].id;
}
async function row(id: string) {
  return (await db.query(
    `SELECT stage, status, priority, claim_id::text AS claim_id, claim_actor FROM tasks WHERE id = $1`, [id])).rows[0];
}
const claim = (taskId: string) => tasksRoutes.handleClaim(validateToolArguments('task_claim', { projectId, taskId, allowedStatuses: ['todo', 'in_progress'] }));
const release = (taskId: string, claimId: string) => tasksRoutes.handleRelease(validateToolArguments('task_release', { projectId, taskId, claimId }));
const update = (args: any) => tasksRoutes.handleUpdate(validateToolArguments('task_update', { projectId, ...args }));
const bulk = (args: any) => tasksRoutes.handleBulkUpdate(validateToolArguments('task_bulk_update', { projectId, ...args }));
const asRole = <T>(role: 'worker' | 'critic' | undefined, fn: () => Promise<T>) => runWithProjectScope({ tokenRole: role } as any, fn);
/** Narrow a tool result's structuredContent: asserts it is present, then returns it typed (replaces per-use `!`). */
function sc(r: { structuredContent?: unknown }): Record<string, any> {
  expect(r.structuredContent, 'result carries structuredContent').toBeDefined();
  return r.structuredContent as Record<string, any>;
}
async function claimOk(taskId: string): Promise<string> {
  const r = await claim(taskId);
  expect(r.isError, JSON.stringify(sc(r))).toBeFalsy();
  return sc(r).claimId ?? sc(r).claim?.claimId ?? (await row(taskId)).claim_id;
}

beforeAll(async () => {
  projectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'fedd576a') RETURNING id`, [`claim-enforce-${STAMP}`])).rows[0].id;
  TASK_CLAIM_CONFIG.enabled = true;
});
afterEach(() => { Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM, { enabled: true }); PUNCH_RULES_CONFIG.mode = SAVED_MODE; });
afterAll(async () => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM);
  await db.query(`DELETE FROM task_claim_events WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)`, [projectId]);
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('(1) release resets claimed -> ready', () => {
  test('a punch at claimed returns to ready on release, claim cleared', async () => {
    setMode('enforce');
    const id = await makeTask('ready');
    const claimId = await claimOk(id);
    expect((await row(id)).stage).toBe('claimed');
    const r = await release(id, claimId);
    expect(r.isError).toBeFalsy();
    const after = await row(id);
    expect(after.claim_id).toBeNull();
    expect(after.stage).toBe(TASK_CLAIM_CONFIG.releaseResetToStage);
    expect(after.stage).toBe('ready');
  });

  test('the target is read from config, not a literal', async () => {
    const id = await makeTask('ready');
    const claimId = await claimOk(id);
    TASK_CLAIM_CONFIG.releaseResetToStage = 'draft';
    await release(id, claimId);
    expect((await row(id)).stage).toBe('draft');
  });

  test('a release at a later stage (verifying) leaves the stage alone', async () => {
    setMode('enforce');
    const id = await makeTask('ready');
    const claimId = await claimOk(id);
    const u = await update({ taskId: id, stage: 'verifying', claimId });
    expect(u.isError, JSON.stringify(sc(u))).toBeFalsy();
    await release(id, claimId);
    const after = await row(id);
    expect(after.claim_id).toBeNull();
    expect(after.stage).toBe('verifying');
  });

  test('a non-punch task keeps its stage on release', async () => {
    const id = await makeTask('ready', null);
    const claimId = await claimOk(id);
    await release(id, claimId);
    expect((await row(id)).stage).toBe('claimed');
  });
});

describe('(2) force does not bypass the claim fence under enforce', () => {
  async function heldTask() {
    const id = await makeTask('ready');
    await claimOk(id);
    return id;
  }

  test.each([[true], [undefined]])('scoped worker, force=%s: refused with the fence code, row unchanged', async (force) => {
    setMode('enforce');
    const id = await heldTask();
    const before = await row(id);
    const r = await asRole('worker', () => update({ taskId: id, priority: 'urgent', ...(force ? { force } : {}) }));
    expect(r.isError).toBe(true);
    expect(sc(r).code).toBe(TASK_CLAIM_CONFIG.refusalCodes.held);
    expect(sc(r).code).toBe('TASK_CLAIM_HELD');
    expect(await row(id)).toEqual(before);
  });

  test('scoped force with a WRONG claimId is refused as claim-mismatch (named code)', async () => {
    setMode('enforce');
    const id = await heldTask();
    const r = await asRole('critic', () => update({ taskId: id, priority: 'urgent', force: true, claimId: '00000000-0000-4000-8000-000000000000' }));
    expect(r.isError).toBe(true);
    expect(sc(r).code).toBe('TASK_CLAIM_MISMATCH');
    expect((await row(id)).priority).toBe('medium');
  });

  test('bulk: a scoped caller\'s force does not stomp a live claim', async () => {
    setMode('enforce');
    const id = await heldTask();
    const r = await asRole('worker', () => bulk({ task_ids: [id], priority: 'urgent', force: true }));
    expect((await row(id)).priority).toBe('medium');
    expect(JSON.stringify(sc(r)) + r.content[0].text).toMatch(/claim|fenced|skipped/i);
  });

  test('task_delete: a scoped caller\'s force:true does not archive a live-claimed punch', async () => {
    setMode('enforce');
    const id = await heldTask();
    const r = await asRole('worker', () => tasksRoutes.handleDelete(validateToolArguments('task_delete', { projectId, taskId: id, force: true })));
    const a = (await db.query(`SELECT archived_at FROM tasks WHERE id = $1`, [id])).rows[0];
    expect(a.archived_at).toBeNull();
    expect(JSON.stringify(sc(r)) + r.content[0].text).toMatch(/held by a live claim/i);
  });

  test('task_delete: a full non-scoped caller may still force-archive under enforce', async () => {
    setMode('enforce');
    const id = await heldTask();
    await asRole(undefined, () => tasksRoutes.handleDelete(validateToolArguments('task_delete', { projectId, taskId: id, force: true })));
    const a = (await db.query(`SELECT archived_at FROM tasks WHERE id = $1`, [id])).rows[0];
    expect(a.archived_at).not.toBeNull();
  });

  test('WHO MAY STILL FORCE: a full non-scoped caller, audited, under enforce', async () => {
    setMode('enforce');
    const id = await heldTask();
    const r = await asRole(undefined, () => update({ taskId: id, priority: 'urgent', force: true }));
    expect(r.isError, JSON.stringify(sc(r))).toBeFalsy();
    expect((await row(id)).priority).toBe('urgent');
    const ev = await db.query(`SELECT 1 FROM task_claim_events WHERE task_id = $1 AND event_type = 'force_override'`, [id]);
    expect(ev.rowCount).toBe(1);
  });

  test('the full-token-only policy is configurable: off => a scoped caller may force', async () => {
    setMode('enforce');
    TASK_CLAIM_CONFIG.enforceForceFullTokenOnly = false;
    const id = await heldTask();
    const r = await asRole('worker', () => update({ taskId: id, priority: 'urgent', force: true }));
    expect(r.isError).toBeFalsy();
    expect((await row(id)).priority).toBe('urgent');
  });

  test('outside enforce (observe) force is unchanged for a scoped caller', async () => {
    setMode('observe');
    const id = await heldTask();
    const r = await asRole('worker', () => update({ taskId: id, priority: 'urgent', force: true }));
    expect(r.isError).toBeFalsy();
    expect((await row(id)).priority).toBe('urgent');
  });
});

describe('(3) evidence-rule refusal has its own named code', () => {
  test('codes are declared and distinct', () => {
    expect(PUNCH_EVIDENCE_RULE_CODE).toBe('PUNCH_EVIDENCE_RULE_FAILED');
    expect(PUNCH_MERGE_RULE_CODE).toBe('PUNCH_MERGE_RULE_FAILED');
    expect(PUNCH_EVIDENCE_RULE_CODE).not.toBe(PUNCH_MERGE_RULE_CODE);
    expect(PUNCH_RULE_REFUSAL_CODES.evidence).toBe(PUNCH_EVIDENCE_RULE_CODE);
    expect(PUNCH_RULE_REFUSAL_CODES.merged).toBe(PUNCH_MERGE_RULE_CODE);
    expect(new PunchMergeRuleError('t', [], 'evidence').code).toBe(PUNCH_EVIDENCE_RULE_CODE);
    expect(new PunchMergeRuleError('t', [], 'merged').code).toBe(PUNCH_MERGE_RULE_CODE);
  });

  test('verifying -> evidence without a verdict: evidence code (single + bulk)', async () => {
    setMode('enforce');
    const id = await makeTask('verifying');
    const r = await update({ taskId: id, stage: 'evidence' });
    expect(r.isError).toBe(true);
    expect(sc(r).code).toBe(PUNCH_EVIDENCE_RULE_CODE);
    expect(sc(r).failures[0].failed.length).toBeGreaterThan(0);
    const b = await bulk({ task_ids: [id], stage: 'evidence' });
    expect(b.isError).toBe(true);
    expect(sc(b).code).toBe(PUNCH_EVIDENCE_RULE_CODE);
    expect((await row(id)).stage).toBe('verifying');
  });

  test('evidence -> merged without evidence: merge code (single + bulk)', async () => {
    setMode('enforce');
    const id = await makeTask('evidence');
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBe(true);
    expect(sc(r).code).toBe(PUNCH_MERGE_RULE_CODE);
    const b = await bulk({ task_ids: [id], stage: 'merged' });
    expect(sc(b).code).toBe(PUNCH_MERGE_RULE_CODE);
  });
});
