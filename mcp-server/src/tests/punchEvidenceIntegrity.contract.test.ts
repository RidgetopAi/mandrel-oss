/**
 * Evidence-stage integrity.
 *  (1) the evidence rule applies the SAME distinct-writer check as merge (credential path + name path);
 *  (2) build.actor / verdict.actor are stamped through normalizeActor and compared normalized;
 *  (3) while a punch sits at evidence, any write whose resulting punch fails the evidence rule is
 *      refused (PUNCH_EVIDENCE_RULE_FAILED) and nothing is written.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { validateToolArguments } from '../middleware/validation.js';
import { PUNCH_RULES_CONFIG } from '../config/taskStageConfig.js';
import {
  evaluateEvidenceRule, evaluateMergeRule, evidenceHoldApplies, stampAuthenticatedActor,
} from '../config/punchMergeRuleConfig.js';

const STAMP = Date.now();
const SHA = 'c'.repeat(40);
const OTHER_SHA = 'd'.repeat(40);
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;
let projectId: string;

const build = (over: Record<string, any> = {}) => ({ sha: SHA, actor: 'alice', role: 'worker', ...over });
const verdict = (over: Record<string, any> = {}) => ({ result: 'PASS', sha: SHA, actor: 'bob', role: 'critic', ...over });

async function makeTask(stage: string, punch: Record<string, any>): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'evidence integrity', 'general', 'medium', 'todo', $2, $3::jsonb) RETURNING id`,
    [projectId, stage, JSON.stringify({ punch })]);
  return r.rows[0].id;
}
const row = async (id: string) => (await db.query('SELECT stage, metadata FROM tasks WHERE id = $1', [id])).rows[0];
const update = (args: any, ctx?: any) => tasksRoutes.handleUpdate(validateToolArguments('task_update', { projectId, ...args }), ctx);
const bulk = (args: any) => tasksRoutes.handleBulkUpdate(validateToolArguments('task_bulk_update', { projectId, ...args }));

beforeAll(async () => {
  PUNCH_RULES_CONFIG.mode = 'enforce';
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'evidence integrity') RETURNING id`, [`punch-evidence-integrity-${STAMP}`]);
  projectId = p.rows[0].id;
});
afterEach(() => { PUNCH_RULES_CONFIG.mode = 'enforce'; });
afterAll(async () => {
  PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE;
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

function expectEvidenceRefusal(r: any, check?: string) {
  expect(r.isError).toBe(true);
  expect(r.structuredContent.code).toBe('PUNCH_EVIDENCE_RULE_FAILED');
  if (check) expect(r.structuredContent.failures[0].failed.map((f: any) => f.check)).toContain(check);
}

describe('(1) evidence applies the distinct-writer check', () => {
  test('pure: credential path — same credential refused, differing credentials pass (names ignored)', () => {
    const same = { build: build({ actor: 'x', credential: 'worker' }), verdict: verdict({ actor: 'y', credential: 'worker' }) };
    expect(evaluateEvidenceRule(same)!.failed.map((f) => f.check)).toEqual(['actor-differs']);
    const diff = { build: build({ actor: 'x', credential: 'worker' }), verdict: verdict({ actor: 'x', credential: 'critic' }) };
    expect(evaluateEvidenceRule(diff)).toBeNull();
  });
  test('pure: name path — same actor refused, distinct pass', () => {
    expect(evaluateEvidenceRule({ build: build({ actor: 'x' }), verdict: verdict({ actor: 'x' }) })!.failed.map((f) => f.check)).toEqual(['actor-differs']);
    expect(evaluateEvidenceRule({ build: build(), verdict: verdict() })).toBeNull();
  });
  test('handler: verifying -> evidence with the build credential\'s own verdict is refused, row unchanged', async () => {
    const id = await makeTask('verifying', {
      build: build({ credential: 'worker' }), verdict: verdict({ credential: 'worker' }),
    });
    const r = await update({ taskId: id, stage: 'evidence' });
    expectEvidenceRefusal(r, 'actor-differs');
    expect((await row(id)).stage).toBe('verifying');
  });
  test('handler: verifying -> evidence with the same actor name is refused; distinct names succeed', async () => {
    const bad = await makeTask('verifying', { build: build({ actor: 'carol' }), verdict: verdict({ actor: 'carol' }) });
    expectEvidenceRefusal(await update({ taskId: bad, stage: 'evidence' }), 'actor-differs');
    expect((await row(bad)).stage).toBe('verifying');
    const ok = await makeTask('verifying', { build: build(), verdict: verdict() });
    expect((await update({ taskId: ok, stage: 'evidence' })).isError).toBeFalsy();
    expect((await row(ok)).stage).toBe('evidence');
  });
});

describe('(2) actor normalization', () => {
  test('stampAuthenticatedActor lowercases through the shared normalizer', () => {
    const out = stampAuthenticatedActor({ build: build({ actor: 'x' }) }, 'Punch-Worker-ABC', 'anonymous');
    expect(out!.build.actor).toBe('punch-worker-abc');
  });
  test('handler: a build written with X-Actor-ID "Punch-Worker-ABC" reads back lowercase', async () => {
    const id = await makeTask('claimed', {});
    const r = await update({ taskId: id, stage: 'verifying', punch: { build: { sha: SHA, actor: 'ignored', role: 'worker' } } }, { actor: 'Punch-Worker-ABC' });
    expect(r.isError).toBeFalsy();
    expect((await row(id)).metadata.punch.build.actor).toBe('punch-worker-abc');
  });
  test('pure: legacy mixed-case "Builder" vs "builder" is ONE writer at evidence and at merge', () => {
    const p = { build: build({ actor: 'Builder' }), verdict: verdict({ actor: 'builder' }) };
    expect(evaluateEvidenceRule(p)!.failed.map((f) => f.check)).toEqual(['actor-differs']);
    expect(evaluateMergeRule(p)!.failed.map((f) => f.check)).toEqual(['actor-differs']);
  });
  test('handler: stored "Builder"/"builder" is refused at evidence and at merge', async () => {
    const ev = await makeTask('verifying', { build: build({ actor: 'Builder' }), verdict: verdict({ actor: 'builder' }) });
    expectEvidenceRefusal(await update({ taskId: ev, stage: 'evidence' }), 'actor-differs');
    const mg = await makeTask('evidence', { build: build({ actor: 'Builder' }), verdict: verdict({ actor: 'builder' }) });
    const r: any = await update({ taskId: mg, stage: 'merged' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent?.code).toBe('PUNCH_MERGE_RULE_FAILED');
  });
});

describe('(3) evidence hold: writes at evidence are re-judged', () => {
  test('evidenceHoldApplies: only evidence -> evidence (or no stage change)', () => {
    expect(evidenceHoldApplies('evidence', undefined)).toBe(true);
    expect(evidenceHoldApplies('evidence', 'evidence')).toBe(true);
    expect(evidenceHoldApplies('evidence', 'merged')).toBe(false);
    expect(evidenceHoldApplies('verifying', undefined)).toBe(false);
  });
  const good = () => ({ build: build(), verdict: verdict() });
  test.each([
    ['verdict deleted via punch {verdict:null}', { punch: { verdict: null } }, 'verdict-present'],
    ['verdict result changed to FAIL', { punch: { verdict: verdict({ result: 'FAIL' }) } }, 'verdict-pass'],
    ['verdict sha changed', { punch: { verdict: verdict({ sha: OTHER_SHA }) } }, 'sha-match'],
  ])('%s is refused, nothing written', async (_n, args, check) => {
    const id = await makeTask('evidence', good());
    const before = await row(id);
    expectEvidenceRefusal(await update({ taskId: id, ...args }), check as string);
    expect(await row(id)).toEqual(before);
  });
  test('metadata.punch route is guarded too', async () => {
    const id = await makeTask('evidence', good());
    const before = await row(id);
    expectEvidenceRefusal(await update({ taskId: id, metadata: { punch: { verdict: null } } }), 'verdict-present');
    expect(await row(id)).toEqual(before);
  });
  test('bulk: verdict deletion at evidence is refused whole-call', async () => {
    const id = await makeTask('evidence', good());
    const before = await row(id);
    expectEvidenceRefusal(await bulk({ task_ids: [id], punch: { verdict: null } }));
    expect(await row(id)).toEqual(before);
  });
  test('writes that leave the verdict intact still succeed', async () => {
    const id = await makeTask('evidence', good());
    const r = await update({ taskId: id, punch: { doneWhen: [] }, metadata: { note: 'x' } });
    expect(r.isError).toBeFalsy();
    const r2 = await update({ taskId: id, priority: 'high' });
    expect(r2.isError).toBeFalsy();
    expect((await row(id)).metadata.punch.verdict).toEqual(verdict());
  });
  test('evidence -> merged with an unchanged verdict still succeeds', async () => {
    const id = await makeTask('evidence', good());
    expect((await update({ taskId: id, stage: 'merged' })).isError).toBeFalsy();
    expect((await row(id)).stage).toBe('merged');
  });
});
