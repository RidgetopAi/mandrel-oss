/**
 * PUNCH doneWhen CLAUSE SHAPE ON EVERY WRITE.
 *
 * Measured 2026-11-06: a clause with owner 'coordinator' was accepted at stage 'evidence' because
 * clause shape was only checked at stage='ready'; a later move to ready was REFUSED and
 * aborted a nightly recovery. A bad clause must be refused when it is WRITTEN.
 *
 * Exercised through the public tool surface (validateToolArguments + routeExecutor) against
 * a real DB, so a schema regression is visible too.
 *
 * ── MUTATION PROBE (recorded) ──
 * Run: `npx vitest run --testTimeout=60000 src/tests/punchDoneWhenAnyStage.contract.test.ts`
 *   Mutation: handlers/tasks.ts task_update `assertWriteDoneWhenShape` guarded with
 *   `if (stage === 'ready')` / `resultingStage === 'ready'` (clause check skipped off-ready):
 *   RED — see the commit message for the counts. Control (unmutated): GREEN.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import { validateToolArguments } from '../middleware/validation.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { assertDoneWhenShape, assertPunchComplete } from '../services/taskPunchCompleteness.js';

const PROJ_NAME = `punch-donewhen-anystage-${Date.now()}`;
let projectId: string;

async function viaPublicTool(toolName: string, rawArgs: any): Promise<any> {
  return routeExecutor(toolName, validateToolArguments(toolName, rawArgs));
}
const textOf = (res: any): string => res?.content?.[0]?.text ?? '';
async function row(id: string) {
  const r = await db.query(`SELECT stage, metadata FROM tasks WHERE id = $1`, [id]);
  return r.rows[0];
}
const lane = (text = 'x', proof = 'mcp-server') => ({ text, owner: 'lane', proof });
const human = (text = 'y') => ({ text, owner: 'human' });

async function mk(stage: string, doneWhen: any = [lane()]): Promise<string> {
  const res = await viaPublicTool('task_create', {
    title: `t-${stage}-${Math.random().toString(36).slice(2)}`,
    projectId,
    stage,
    punch: { doneWhen, proofKind: 'test' },
  });
  expect(res.isError, textOf(res)).toBeFalsy();
  return res.structuredContent.task.id;
}

beforeAll(async () => {
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'doneWhen any-stage') RETURNING id`, [PROJ_NAME]);
  projectId = p.rows[0].id;
});
afterAll(async () => {
  await db.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
});

describe('doneWhen clause shape is refused on write at ANY stage', () => {
  test("stage evidence: owner 'coordinator' via punch arg is refused naming doneWhen[1].owner, nothing written", async () => {
    const id = await mk('evidence');
    const before = await row(id);
    const res = await viaPublicTool('task_update', { projectId, taskId: id, punch: { doneWhen: [lane(), { text: 'z', owner: 'coordinator' }] } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('doneWhen[1].owner');
    expect(textOf(res)).toContain('NOTHING WAS WRITTEN');
    expect(await row(id)).toEqual(before);
  });

  test("stage evidence: owner 'coordinator' via metadata.punch.doneWhen is refused, nothing written", async () => {
    const id = await mk('evidence');
    const before = await row(id);
    const res = await viaPublicTool('task_update', { projectId, taskId: id, metadata: { punch: { doneWhen: [{ text: 'z', owner: 'coordinator' }] } } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('doneWhen[0].owner');
    expect(await row(id)).toEqual(before);
  });

  test('stage draft: a lane clause without proof is refused naming doneWhen[0].proof, nothing written', async () => {
    const id = await mk('draft');
    const before = await row(id);
    const res = await viaPublicTool('task_update', { projectId, taskId: id, punch: { doneWhen: [{ text: 'z', owner: 'lane' }] } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('doneWhen[0].proof');
    expect(await row(id)).toEqual(before);
  });

  test('task_create at draft with a bad clause is refused and no row is created', async () => {
    const title = `bad-create-${Date.now()}`;
    const res = await viaPublicTool('task_create', { title, projectId, stage: 'draft', punch: { doneWhen: [{ text: 'z', owner: 'coordinator' }] } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('doneWhen[0].owner');
    const c = await db.query(`SELECT count(*)::int AS c FROM tasks WHERE project_id = $1 AND title = $2`, [projectId, title]);
    expect(c.rows[0].c).toBe(0);
  });

  test('task_bulk_update with a bad clause is refused, rows untouched', async () => {
    const id = await mk('evidence');
    const before = await row(id);
    const res = await viaPublicTool('task_bulk_update', { projectId, task_ids: [id], punch: { doneWhen: [{ text: 'z', owner: 'coordinator' }] } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('doneWhen[0].owner');
    expect(await row(id)).toEqual(before);
  });

  test.each(['draft', 'ready', 'claimed', 'verifying', 'evidence'])('a valid clause list is accepted at stage %s', async (stage) => {
    const id = await mk(stage);
    const res = await viaPublicTool('task_update', { projectId, taskId: id, punch: { doneWhen: [lane('a', 'p1'), human('b')] } });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect((await row(id)).metadata.punch.doneWhen).toEqual([lane('a', 'p1'), human('b')]);
  });

  test('a legacy bare-string doneWhen is still accepted before ready', async () => {
    const id = await mk('draft', 'legacy prose');
    const res = await viaPublicTool('task_update', { projectId, taskId: id, punch: { doneWhen: 'still prose' } });
    expect(res.isError, textOf(res)).toBeFalsy();
  });
});

describe('ready gate and any-stage check share ONE validator', () => {
  test.each([
    [[{ text: 'a', owner: 'coordinator' }], 'doneWhen[0].owner'],
    [[lane(), { text: 'a', owner: 'lane' }], 'doneWhen[1].proof'],
    [[{ text: '  ', owner: 'human' }], 'doneWhen[0].text'],
  ])('both paths reject %j with the same message', (doneWhen, field) => {
    let anyStage = '';
    let ready = '';
    try { assertDoneWhenShape('task_update', doneWhen); } catch (e: any) { anyStage = e.message; }
    try {
      assertPunchComplete('task_update', 'ready', 'title', { punch: { doneWhen, proofKind: 'test' } }, true);
    } catch (e: any) { ready = e.message; }
    expect(anyStage).toContain(field);
    expect(ready).toBe(anyStage);
  });
});
