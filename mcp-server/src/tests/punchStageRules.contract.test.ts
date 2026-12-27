/**
 * P2a punch stage rules.
 * (1) the transition table is declared next to TASK_STAGES and only names real stages;
 * (2) MANDREL_PUNCH_RULES off | observe | enforce against a real DB, single and bulk;
 * (3) the env reader defaults to observe and throws on an unknown value.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { validateToolArguments } from '../middleware/validation.js';
import {
  TASK_STAGES, TASK_STAGE_TRANSITIONS, PUNCH_RULES_CONFIG, PUNCH_RULES_MODES,
  readPunchRulesMode, legalStageTargets, isLegalStageMove, type PunchRulesMode,
} from '../config/taskStageConfig.js';

const STAMP = Date.now();
let projectId: string;
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;

async function makeTask(stage: string): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'punch rule fuse', 'general', 'medium', 'todo', $2, '{"punch":{}}'::jsonb) RETURNING id`,
    [projectId, stage]); // 144db47e: a no-punch task is rule-exempt, so these fixtures carry a (empty) punch
  return r.rows[0].id;
}
async function stageOf(id: string): Promise<string | null> {
  return (await db.query('SELECT stage FROM tasks WHERE id = $1', [id])).rows[0].stage;
}
async function update(args: any): Promise<any> {
  return tasksRoutes.handleUpdate(validateToolArguments('task_update', { projectId, ...args }));
}
async function bulk(args: any): Promise<any> {
  return tasksRoutes.handleBulkUpdate(validateToolArguments('task_bulk_update', { projectId, ...args }));
}
function setMode(m: PunchRulesMode) { PUNCH_RULES_CONFIG.mode = m; }

beforeAll(async () => {
  const p = await db.query(
    `INSERT INTO projects (name, description) VALUES ($1, 'punch stage rules') RETURNING id`,
    [`punch-stage-rules-${STAMP}`]);
  projectId = p.rows[0].id;
});
afterEach(() => { PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE; });
afterAll(async () => {
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('transition table (clause 1)', () => {
  test('every stage name in the table is in TASK_STAGES', () => {
    const known = new Set<string>(TASK_STAGES);
    for (const [from, targets] of Object.entries(TASK_STAGE_TRANSITIONS)) {
      expect(known.has(from), from).toBe(true);
      for (const t of targets) expect(known.has(t), `${from}->${t}`).toBe(true);
    }
    expect(Object.keys(TASK_STAGE_TRANSITIONS).sort()).toEqual([...TASK_STAGES].sort());
  });

  test.each([
    ['claimed', 'ready'], ['verifying', 'ready'], ['verifying', 'draft'], ['evidence', 'verifying'],
    ['merged', 'deployed'], ['merged', 'ready'], ['ready', 'claimed'],
  ])('%s -> %s is legal', (from, to) => {
    expect(isLegalStageMove(from, to)).toBe(true);
  });

  test('any -> draft is legal, same-stage is legal, ready -> merged is not', () => {
    for (const s of TASK_STAGES) {
      expect(isLegalStageMove(s, 'draft')).toBe(true);
      expect(isLegalStageMove(s, s)).toBe(true);
    }
    expect(isLegalStageMove('ready', 'merged')).toBe(false);
    expect(legalStageTargets('ready')).toEqual(['claimed', 'draft']);
  });
});

describe('MANDREL_PUNCH_RULES config (clause 3)', () => {
  test('unset/empty default to observe; known values parse; unknown throws', () => {
    expect(readPunchRulesMode(undefined)).toBe('observe');
    expect(readPunchRulesMode('')).toBe('observe');
    for (const m of PUNCH_RULES_MODES) expect(readPunchRulesMode(m.toUpperCase())).toBe(m);
    expect(() => readPunchRulesMode('enforcing')).toThrow(/MANDREL_PUNCH_RULES.*off, observe, enforce/);
  });
  test('the live default is observe', () => {
    expect(ORIGINAL_MODE).toBe('observe');
  });
});

describe('task_update (clause 2)', () => {
  test('enforce: ready -> merged refused naming from, to, legal targets; row unchanged', async () => {
    setMode('enforce');
    const id = await makeTask('ready');
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBe(true);
    const text = r.content[0].text;
    expect(text).toContain('ready');
    expect(text).toContain('merged');
    expect(text).toContain('claimed, draft');
    expect(r.structuredContent.code).toBe('PUNCH_STAGE_ILLEGAL_MOVE');
    expect(await stageOf(id)).toBe('ready');
  });

  test('enforce: ready -> claimed succeeds', async () => {
    setMode('enforce');
    const id = await makeTask('ready');
    const r = await update({ taskId: id, stage: 'claimed' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.stageRule).toBeUndefined();
    expect(await stageOf(id)).toBe('claimed');
  });

  test('observe: ready -> merged applied and stageRule reported', async () => {
    setMode('observe');
    const id = await makeTask('ready');
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.stageRule).toMatchObject({ from: 'ready', to: 'merged', legal: false });
    expect(typeof r.structuredContent.stageRule.rule).toBe('string');
    expect(await stageOf(id)).toBe('merged');
  });

  test('observe: a legal move carries no stageRule', async () => {
    setMode('observe');
    const id = await makeTask('ready');
    const r = await update({ taskId: id, stage: 'claimed' });
    expect(r.structuredContent.stageRule).toBeUndefined();
  });

  test('off: ready -> merged applied, no stageRule block', async () => {
    setMode('off');
    const id = await makeTask('ready');
    const r = await update({ taskId: id, stage: 'merged' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.stageRule).toBeUndefined();
    expect(await stageOf(id)).toBe('merged');
  });
});

describe('task_bulk_update (clause 2)', () => {
  test('enforce: one illegal row refuses the whole call; nothing written', async () => {
    setMode('enforce');
    const a = await makeTask('ready');
    const b = await makeTask('claimed');
    const r = await bulk({ task_ids: [a, b], stage: 'verifying' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('PUNCH_STAGE_ILLEGAL_MOVE');
    expect(r.content[0].text).toContain('ready -> verifying');
    expect(await stageOf(a)).toBe('ready');
    expect(await stageOf(b)).toBe('claimed');
  });

  test('enforce: all-legal sweep succeeds', async () => {
    setMode('enforce');
    const a = await makeTask('ready');
    const b = await makeTask('ready');
    const r = await bulk({ task_ids: [a, b], stage: 'claimed' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.stageRules).toBeUndefined();
    expect(await stageOf(a)).toBe('claimed');
  });

  test('observe: applied, per-row stageRules reported', async () => {
    setMode('observe');
    const a = await makeTask('ready');
    const b = await makeTask('claimed');
    const r = await bulk({ task_ids: [a, b], stage: 'verifying' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.stageRules).toHaveLength(1);
    expect(r.structuredContent.stageRules[0]).toMatchObject({ taskId: a, from: 'ready', to: 'verifying', legal: false });
    expect(await stageOf(a)).toBe('verifying');
  });

  test('off: no stageRules block', async () => {
    setMode('off');
    const a = await makeTask('ready');
    const r = await bulk({ task_ids: [a], stage: 'merged' });
    expect(r.structuredContent.stageRules).toBeUndefined();
    expect(await stageOf(a)).toBe('merged');
  });
});
