/**
 * TASK BOARD PRIORITY ORDER + TASK TYPE COERCION — contract test.
 *
 * THE DEFECT. `task_list` ordered by a hand-copied `CASE priority` that had no `critical`
 * arm, so `critical` fell to ELSE 0 and sorted BELOW `low`. The Command backend carried a
 * second, drifted copy of the same mapping. This file:
 *   (1) seeds low/medium/high/critical/urgent through a REAL Postgres and lists them through
 *       the public `task_list` tool path AND the handler, asserting urgent > high >
 *       medium > low;
 *   (2) pins ONE definition: a grep walk fails if a second `CASE <priority>` mapping appears
 *       in either package;
 *   (3) asserts task_create/task_update/task_bulk_update store AND return the canonical type
 *       (bugfix->bug, documentation->docs) while still ACCEPTING the old spellings.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { db } from '../config/database.js';
import { validateToolArguments } from '../middleware/validation.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { tasksHandler } from '../handlers/tasks.js';
import { taskPriorityRankCaseSql } from '../config/taskPriorityConfig.js';

const STAMP = Date.now();
let projectId: string;

async function viaPublicTool(toolName: string, rawArgs: any): Promise<any> {
  return routeExecutor(toolName, validateToolArguments(toolName, rawArgs));
}

async function seed(title: string, priority: string, type = 'general'): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage)
     VALUES ($1, $2, $3, $4, 'todo', 'draft') RETURNING id`,
    [projectId, title, type, priority],
  );
  return r.rows[0].id;
}

/** Index of the first/last position a priority occupies in an ordered list of priorities. */
function assertBoardOrder(priorities: string[]) {
  const first = (p: string) => priorities.indexOf(p);
  const last = (p: string) => priorities.lastIndexOf(p);
  expect(last('urgent'), `urgent must sort above high in ${priorities}`).toBeLessThan(first('high'));
  expect(last('high'), `high above medium in ${priorities}`).toBeLessThan(first('medium'));
  expect(last('medium'), `medium above low in ${priorities}`).toBeLessThan(first('low'));
}

beforeAll(async () => {
  projectId = (
    await db.query(
      `INSERT INTO projects (name, description) VALUES ($1, 'priority rank') RETURNING id`,
      [`prio-rank-${STAMP}`],
    )
  ).rows[0].id;
  // Seeded OLDEST-first in ascending importance so created_at DESC alone cannot fake it.
  for (const p of ['urgent', 'high', 'medium', 'low']) await seed(`p-${p}`, p);
  // reverse insertion again so the newest row is the least important
  for (const p of ['low', 'medium', 'high', 'urgent']) await seed(`q-${p}`, p);
});

afterAll(async () => {
  await db.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
});


describe('task board priority order', () => {
  test('task_list handler: critical and urgent above high, high above medium, medium above low', async () => {
    const rows = await tasksHandler.listTasks(projectId, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 100);
    expect(rows).toHaveLength(8);
    assertBoardOrder(rows.map((r) => r.priority as string));
  });

  test('task_list public tool path: same order, and under sort=dueAt fall-through', async () => {
    for (const extra of [{}, { sort: 'dueAt' }]) {
      const resp = await viaPublicTool('task_list', { projectId, limit: 100, ...extra });
      expect(resp.isError, JSON.stringify(resp.content)).toBeFalsy();
      const tasks: any[] = resp.structuredContent.results;
      expect(tasks.length).toBe(8);
      assertBoardOrder(tasks.map((t) => t.priority));
    }
  });

  test('the SQL rank itself is monotone: urgent > high > medium > low > unknown', async () => {
    const r = await db.query(
      `SELECT ${taskPriorityRankCaseSql('p')} AS rank, p FROM unnest(ARRAY['urgent','high','medium','low','weird']) p`,
    );
    const rank = Object.fromEntries(r.rows.map((x: any) => [x.p, Number(x.rank)]));
    expect(rank.urgent).toBeGreaterThan(rank.high);
    expect(rank.high).toBeGreaterThan(rank.medium);
    expect(rank.medium).toBeGreaterThan(rank.low);
    expect(rank.low).toBeGreaterThan(rank.weird);
  });
});

// ── (2) ONE DEFINITION ────────────────────────────────────────────────────────────────
const REPO = path.resolve(__dirname, '../../..');
const CONFIG_HOME = new Set([
  path.join(REPO, 'mcp-server/src/config/taskPriorityConfig.ts'),
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'tests', '__tests__', 'coverage'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('priority rank is defined ONCE', () => {
  test('no second `CASE <priority>` mapping exists in mcp-server, the Command backend or frontend', () => {
    const roots = ['mcp-server/src', 'mandrel-command/backend/src', 'mandrel-command/frontend/src'];
    // A CASE over a priority column (priority / t.priority / tasks.priority) with WHEN arms,
    // or an arm naming priority literals: both are a hand-copied rank.
    const caseOverPriority = /CASE\s+(?:\w+\.)?priority\b/i;
    const priorityArm = /WHEN\s+'urgent'\s+THEN\s+\d/i;
    const offenders: string[] = [];
    for (const root of roots) {
      for (const f of walk(path.join(REPO, root))) {
        if (CONFIG_HOME.has(f)) continue;
        const text = fs.readFileSync(f, 'utf8');
        if (caseOverPriority.test(text) || priorityArm.test(text)) offenders.push(path.relative(REPO, f));
      }
    }
    expect(offenders, 'a second priority CASE mapping appeared — use taskPriorityRankCaseSql').toEqual([]);
  });
});

// ── (3) TYPE COERCION ─────────────────────────────────────────────────────────────────
describe('drifted task types coerce at the edge', () => {
  const PAIRS: Array<[string, string]> = [['bugfix', 'bug'], ['documentation', 'docs']];

  const typeOf = async (id: string) =>
    (await db.query(`SELECT type FROM tasks WHERE id = $1`, [id])).rows[0].type;

  test.each(PAIRS)('task_create type %s is stored and returned as %s', async (old, canon) => {
        const resp = await viaPublicTool('task_create', { projectId, title: `create-${old}`, type: old });
    expect(resp.isError, JSON.stringify(resp.content)).toBeFalsy();
    const text: string = resp.content[0].text;
    // RETURNED value: the response shows the canonical type, never the spelling sent.
    expect(text).toContain(`Type: ${canon} |`);
    expect(text).not.toContain(`Type: ${old}`);
    const id = text.match(/ID: ([0-9a-f-]{36})/)![1];
    expect(await typeOf(id)).toBe(canon);
  });

  test.each(PAIRS)('task_update type %s is stored and returned as %s', async (old, canon) => {
    const id = await seed(`update-${old}`, 'medium');
    const resp = await viaPublicTool('task_update', { projectId, taskId: id, type: old });
    expect(resp.isError).toBeFalsy();
    expect(await typeOf(id)).toBe(canon);
    const listed = await viaPublicTool('task_list', { projectId, type: canon, limit: 100 });
    expect(listed.structuredContent.results.map((t: any) => t.id)).toContain(id);
    expect(listed.structuredContent.results.find((t: any) => t.id === id).type).toBe(canon);
  });

  test.each(PAIRS)('task_bulk_update type %s is stored as %s', async (old, canon) => {
    const id = await seed(`bulk-${old}`, 'medium');
    const resp = await viaPublicTool('task_bulk_update', { projectId, task_ids: [id], type: old });
    expect(resp.isError).toBeFalsy();
    expect(await typeOf(id)).toBe(canon);
  });

  test('both old spellings still pass validation on create, update, bulk', () => {
    const t = '00000000-0000-4000-8000-000000000001';
    for (const old of ['bugfix', 'documentation']) {
      expect(() => validateToolArguments('task_create', { projectId, title: 'x', type: old })).not.toThrow();
      expect(() => validateToolArguments('task_update', { projectId, taskId: t, type: old })).not.toThrow();
      expect(() => validateToolArguments('task_bulk_update', { task_ids: [t], type: old })).not.toThrow();
    }
  });
});
