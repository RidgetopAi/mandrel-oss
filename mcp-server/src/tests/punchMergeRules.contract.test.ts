/**
 * P2b punch merge rules.
 * (1) canonical build/verdict shapes validated on write;
 * (2) enforce: evidence -> merged only with PASS at build.sha from a different role;
 * (3) observe: bad cases applied with a mergeRule block; off: no block.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { validateToolArguments } from '../middleware/validation.js';
import { PUNCH_RULES_CONFIG, type PunchRulesMode } from '../config/taskStageConfig.js';
import { evaluateMergeRule } from '../config/punchMergeRuleConfig.js';

const STAMP = Date.now();
let projectId: string;
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

const build = (over: Record<string, any> = {}) => ({ sha: SHA, actor: 'alice', role: 'worker', ...over });
const verdict = (over: Record<string, any> = {}) => ({ result: 'PASS', sha: SHA, actor: 'bob', role: 'critic', ...over });

// an earlier change: a no-punch task is rule-exempt; a null punch here means a punch with no evidence.
async function makeTask(punch: Record<string, any> | null, stage = 'evidence'): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'merge rule fuse', 'general', 'medium', 'todo', $2, $3::jsonb) RETURNING id`,
    [projectId, stage, JSON.stringify({ punch: punch ?? {} })]);
  return r.rows[0].id;
}
async function row(id: string) {
  return (await db.query('SELECT stage, metadata, updated_at FROM tasks WHERE id = $1', [id])).rows[0];
}
async function update(args: any): Promise<any> {
  return tasksRoutes.handleUpdate(validateToolArguments('task_update', { projectId, ...args }));
}
async function bulk(args: any): Promise<any> {
  return tasksRoutes.handleBulkUpdate(validateToolArguments('task_bulk_update', { projectId, ...args }));
}
function setMode(m: PunchRulesMode) { PUNCH_RULES_CONFIG.mode = m; }

const BAD_CASES: Array<[string, Record<string, any> | null, string]> = [
  ['FAIL verdict', { build: build(), verdict: verdict({ result: 'FAIL' }) }, 'verdict-pass'],
  ['UNMEASURED verdict', { build: build(), verdict: verdict({ result: 'UNMEASURED' }) }, 'verdict-pass'],
  ['verdict sha differs from build sha', { build: build(), verdict: verdict({ sha: OTHER_SHA }) }, 'sha-match'],
  ['verdict actor equals build actor', { build: build(), verdict: verdict({ actor: 'alice' }) }, 'actor-differs'],
  ['missing build', { verdict: verdict() }, 'build-present'],
  ['missing verdict', { build: build() }, 'verdict-present'],
  ['no punch evidence at all', null, 'build-present'],
];

beforeAll(async () => {
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'punch merge rules') RETURNING id`, [`punch-merge-rules-${STAMP}`]);
  projectId = p.rows[0].id;
});
afterEach(() => { PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE; });
afterAll(async () => {
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('evaluateMergeRule (pure)', () => {
  test('good evidence passes; the SAME actor with different declared roles is refused', () => {
    expect(evaluateMergeRule({ build: build({ actor: 'x' }), verdict: verdict({ actor: 'y' }) })).toBeNull();
    const r = evaluateMergeRule({ build: build({ actor: 'x', role: 'worker' }), verdict: verdict({ actor: 'x', role: 'critic' }) });
    expect(r!.failed.map((f) => f.check)).toEqual(['actor-differs']);
  });
  test('missing fields are reported, not thrown', () => {
    expect(evaluateMergeRule(undefined)!.failed.map((f) => f.check)).toEqual(['build-present', 'verdict-present']);
    expect(evaluateMergeRule({ build: {}, verdict: {} })!.failed.length).toBeGreaterThan(0);
  });
});

describe('canonical shape validated on write (clause 1)', () => {
  test.each([
    ['unknown result', { verdict: verdict({ result: 'MAYBE' }) }, /verdict\.result must be one of PASS, FAIL, UNMEASURED/],
    ['missing verdict.sha', { verdict: { result: 'PASS', actor: 'b', role: 'critic' } }, /verdict\.sha must be a non-empty string/],
    ['non-object build', { build: 'abc' }, /build must be an object/],
    ['non-string build.role', { build: build({ role: 7 }) }, /build\.role must be a non-empty string/],
    ['extra key', { build: build({ extra: 1 }) }, /build\.extra is not a canonical field/],
  ])('%s is rejected with a clear error, row unchanged', async (_n, punch, re) => {
    for (const mode of ['observe', 'enforce'] as const) {
      setMode(mode);
      const id = await makeTask(null, 'verifying');
      const before = await row(id);
      const r = await update({ taskId: id, punch });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(re);
      expect(r.structuredContent.code).toBe('PUNCH_EVIDENCE_MALFORMED');
      expect((await row(id)).metadata).toEqual(before.metadata);
    }
  });
  test('a well-formed build is accepted and stored', async () => {
    setMode('enforce');
    const id = await makeTask(null, 'verifying');
    const r = await update({ taskId: id, punch: { build: build() } });
    expect(r.isError).toBeFalsy();
    expect((await row(id)).metadata.punch.build).toEqual(build());
  });
});

describe('enforce (clause 2)', () => {
  test('PASS at build sha from a different role: evidence -> merged succeeds', async () => {
    setMode('enforce');
    const id = await makeTask({ build: build(), verdict: verdict() });
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.mergeRule).toBeUndefined();
    expect((await row(id)).stage).toBe('merged');
  });

  test('verdict supplied in the same call counts (resulting state is judged)', async () => {
    setMode('enforce');
    const id = await makeTask({ build: build() });
    const r = await update({ taskId: id, stage: 'merged', punch: { verdict: verdict() } });
    expect(r.isError).toBeFalsy();
    expect((await row(id)).stage).toBe('merged');
  });

  test.each(BAD_CASES)('refused: %s — names the failed check, row unchanged', async (_n, punch, check) => {
    setMode('enforce');
    const id = await makeTask(punch);
    const before = await row(id);
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(check);
    expect(r.structuredContent.code).toBe('PUNCH_MERGE_RULE_FAILED');
    expect(r.structuredContent.failures[0].failed.map((f: any) => f.check)).toContain(check);
    const after = await row(id);
    expect(after.stage).toBe('evidence');
    expect(after.metadata).toEqual(before.metadata);
    expect(after.updated_at).toEqual(before.updated_at);
  });

  test('bulk: one bad row refuses the whole call', async () => {
    setMode('enforce');
    const good = await makeTask({ build: build(), verdict: verdict() });
    const bad = await makeTask({ build: build(), verdict: verdict({ actor: 'alice' }) });
    const r = await bulk({ task_ids: [good, bad], stage: 'merged' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_MERGE_RULE_FAILED');
    expect((await row(good)).stage).toBe('evidence');
    expect((await row(bad)).stage).toBe('evidence');
  });
});

describe('observe (clause 3)', () => {
  test('good evidence: applied, no mergeRule block', async () => {
    setMode('observe');
    const id = await makeTask({ build: build(), verdict: verdict() });
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.structuredContent.mergeRule).toBeUndefined();
    expect((await row(id)).stage).toBe('merged');
  });

  test.each(BAD_CASES)('applied with mergeRule block: %s', async (_n, punch, check) => {
    setMode('observe');
    const id = await makeTask(punch);
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.mergeRule.passed).toBe(false);
    expect(r.structuredContent.mergeRule.failed.map((f: any) => f.check)).toContain(check);
    expect((await row(id)).stage).toBe('merged');
  });

  test('bulk: applied with per-row mergeRules', async () => {
    setMode('observe');
    const good = await makeTask({ build: build(), verdict: verdict() });
    const bad = await makeTask({ build: build(), verdict: verdict({ sha: OTHER_SHA }) });
    const r = await bulk({ task_ids: [good, bad], stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.mergeRules).toHaveLength(1);
    expect(r.structuredContent.mergeRules[0].taskId).toBe(bad);
    expect((await row(bad)).stage).toBe('merged');
  });
});

describe('off', () => {
  test.each(BAD_CASES)('no mergeRule block, move applied: %s', async (_n, punch) => {
    setMode('off');
    const id = await makeTask(punch);
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.mergeRule).toBeUndefined();
    expect((await row(id)).stage).toBe('merged');
  });
});

describe('canonical shape validated on task_create (clause 1, create path)', () => {
  const create = (args: any) =>
    tasksRoutes.handleCreate(validateToolArguments('task_create', { projectId, title: `create shape ${STAMP}`, ...args }));
  const count = async () =>
    Number((await db.query('SELECT count(*) FROM tasks WHERE project_id = $1 AND title = $2', [projectId, `create shape ${STAMP}`])).rows[0].count);

  test.each([
    ['punch arg', { punch: { verdict: verdict({ result: 'MAYBE' }) } }],
    ['metadata.punch', { metadata: { punch: { verdict: verdict({ result: 'MAYBE' }) } } }],
  ])('malformed verdict via %s is refused in observe and enforce, nothing written', async (_n, args) => {
    for (const mode of ['observe', 'enforce'] as const) {
      setMode(mode);
      const before = await count();
      const r = await create(args);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/verdict\.result must be one of PASS, FAIL, UNMEASURED/);
      expect(r.structuredContent?.code).toBe('PUNCH_EVIDENCE_MALFORMED');
      expect(await count()).toBe(before);
    }
  });
  test('off skips the shape check', async () => {
    setMode('off');
    const r = await create({ punch: { verdict: verdict({ result: 'MAYBE' }) } });
    expect(r.isError).toBeFalsy();
  });
  test('a well-formed build/verdict on create is stored', async () => {
    setMode('enforce');
    const r = await create({ punch: { build: build(), verdict: verdict() } });
    expect(r.isError).toBeFalsy();
    const m = (await db.query('SELECT metadata FROM tasks WHERE project_id = $1 AND title = $2 ORDER BY created_at DESC LIMIT 1', [projectId, `create shape ${STAMP}`])).rows[0].metadata;
    expect(m.punch.verdict).toEqual(verdict());
  });
});
