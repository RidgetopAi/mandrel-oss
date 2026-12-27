/**
 * P2c per-instance punch-loop switch.
 * MANDREL_PUNCH_LOOP on | off against a real DB: claim and stage moves refused when off with an
 * error naming the switch; filing and editing text still work; on = unchanged; status reports it.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { systemRoutes } from '../routes/system.routes.js';
import { validateToolArguments } from '../middleware/validation.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';
import { PUNCH_LOOP_CONFIG, readPunchLoopMode, type PunchLoopMode } from '../config/taskStageConfig.js';

const STAMP = Date.now();
let projectId: string;
const ORIGINAL = PUNCH_LOOP_CONFIG.mode;
const ORIGINAL_CLAIM_ENABLED = TASK_CLAIM_CONFIG.enabled;
const setLoop = (m: PunchLoopMode) => { PUNCH_LOOP_CONFIG.mode = m; };
const PUNCH = { doneWhen: [{ text: 'it works', owner: 'human' }], proofKind: 'look' };

async function makeTask(stage: string | null, punch = true): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'loop switch fuse', 'general', 'medium', 'todo', $2, $3::jsonb) RETURNING id`,
    [projectId, stage, JSON.stringify(punch ? { punch: PUNCH } : {})]);
  return r.rows[0].id;
}
const stageOf = async (id: string) => (await db.query('SELECT stage FROM tasks WHERE id = $1', [id])).rows[0].stage;
const text = (res: any) => String(res?.content?.[0]?.text ?? '');
const update = (args: any) => tasksRoutes.handleUpdate(validateToolArguments('task_update', { projectId, ...args }));
const bulk = (args: any) => tasksRoutes.handleBulkUpdate(validateToolArguments('task_bulk_update', { projectId, ...args }));
const claim = (taskId: string) => tasksRoutes.handleClaim(validateToolArguments('task_claim', { projectId, taskId }));

beforeAll(async () => {
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'punch loop switch') RETURNING id`, [`punch-loop-switch-${STAMP}`]);
  projectId = p.rows[0].id;
  (TASK_CLAIM_CONFIG as any).enabled = true; // claim fencing is off by default; the switch must be judged with it on
});
afterEach(() => { PUNCH_LOOP_CONFIG.mode = ORIGINAL; });
afterAll(async () => {
  (TASK_CLAIM_CONFIG as any).enabled = ORIGINAL_CLAIM_ENABLED;
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('MANDREL_PUNCH_LOOP=off (clause 1)', () => {
  test('claiming a punch is refused naming the switch; the row is untouched', async () => {
    setLoop('off');
    const id = await makeTask('ready');
    const res = await claim(id);
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/MANDREL_PUNCH_LOOP=off/);
    expect(text(res)).toMatch(/punch loop is disabled/);
    const row = (await db.query('SELECT claim_id, stage FROM tasks WHERE id = $1', [id])).rows[0];
    expect(row.claim_id).toBeNull();
    expect(row.stage).toBe('ready');
  });

  test('a plain (non-punch) task can still be claimed', async () => {
    setLoop('off');
    const id = await makeTask(null, false);
    const res = await claim(id);
    expect(res.structuredContent?.claimed).toBe(true);
  });

  test.each([
    ['ready', 'claimed'],
    ['evidence', 'merged'],
  ])('task_update %s -> %s is refused naming the switch, in every rules mode', async (from, to) => {
    setLoop('off');
    const id = await makeTask(from);
    const res = await update({ taskId: id, stage: to });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/MANDREL_PUNCH_LOOP=off/);
    expect(await stageOf(id)).toBe(from);
  });

  test('task_bulk_update past ready is refused; task_create past ready is refused', async () => {
    setLoop('off');
    const id = await makeTask('ready');
    const res = await bulk({ task_ids: [id], stage: 'claimed' });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/MANDREL_PUNCH_LOOP=off/);
    expect(await stageOf(id)).toBe('ready');
    const created = await tasksRoutes.handleCreate(validateToolArguments('task_create', { projectId, title: 'x', stage: 'merged' }));
    expect(created.isError).toBe(true);
    expect(text(created)).toMatch(/MANDREL_PUNCH_LOOP=off/);
  });

  test('creating a punch at ready and editing its description still succeed', async () => {
    setLoop('off');
    const created = await tasksRoutes.handleCreate(validateToolArguments('task_create', {
      projectId, title: 'filed while off', stage: 'ready', punch: PUNCH }));
    expect(created.isError).toBeFalsy();
    const id = (await db.query(`SELECT id FROM tasks WHERE project_id = $1 AND title = 'filed while off'`, [projectId])).rows[0].id;
    const edited = await update({ taskId: id, description: 'new words' });
    expect(edited.isError).toBeFalsy();
    expect((await db.query('SELECT description FROM tasks WHERE id = $1', [id])).rows[0].description).toBe('new words');
    // retreat moves (to ready/draft) are not loop moves
    const parked = await update({ taskId: id, stage: 'draft' });
    expect(parked.isError).toBeFalsy();
  });
});

describe('switch unset / on behaves as before (clause 2)', () => {
  test('claim and ready -> claimed work when on', async () => {
    setLoop('on');
    const a = await makeTask('ready');
    expect((await update({ taskId: a, stage: 'claimed' })).isError).toBeFalsy();
    expect(await stageOf(a)).toBe('claimed');
    const b = await makeTask('ready');
    expect((await claim(b)).structuredContent?.claimed).toBe(true);
  });

  test('status reports punchLoop on and off, text and structured', async () => {
    for (const m of ['on', 'off'] as const) {
      setLoop(m);
      const res = await systemRoutes.handleStatus();
      expect(res.structuredContent!.featureFlags.punchLoop).toBe(m);
      expect(text(res)).toContain(`Punch loop: ${m}`);
    }
  });
});

describe('config reader (clause 3)', () => {
  test('defaults to on; accepts on/off; unknown value throws', () => {
    expect(readPunchLoopMode(undefined)).toBe('on');
    expect(readPunchLoopMode('')).toBe('on');
    expect(readPunchLoopMode(' OFF ')).toBe('off');
    expect(() => readPunchLoopMode('maybe')).toThrow(/MANDREL_PUNCH_LOOP="maybe" is not valid/);
  });
  test('declared in the root .env.example and the generated config reference', async () => {
    const { readFileSync } = await import('node:fs');
    const root = new URL('../../../', import.meta.url);
    expect(readFileSync(new URL('.env.example', root), 'utf8')).toMatch(/^MANDREL_PUNCH_LOOP=on$/m);
    expect(readFileSync(new URL('docs/reference/configuration.md', root), 'utf8')).toMatch(/`MANDREL_PUNCH_LOOP`.*`on`/);
  });
});
