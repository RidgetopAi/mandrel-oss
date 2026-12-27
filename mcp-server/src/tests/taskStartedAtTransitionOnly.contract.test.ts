/**
 * `started_at` STAMPS ON THE TRANSITION INTO in_progress ONLY — Contract Test
 * (the twin of an earlier change / completed_at, one column over).
 *
 * Rule (the coordinator + the operator, 2026-11-05): started_at is stamped only when the row's PREVIOUS status
 * was not in_progress. Re-saving an in_progress task leaves it unchanged; in_progress ->
 * blocked -> in_progress is a fresh transition and stamps a NEW value.
 *
 * The load-bearing assertion is "a re-save leaves it byte-identical": "in_progress sets a
 * timestamp" passes against the bare `started_at = CURRENT_TIMESTAMP` and proves nothing.
 * Both write paths (task_update and task_bulk_update) are covered.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import { validateToolArguments } from '../middleware/validation.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';

const PROJ_NAME = `started-at-transition-only-${Date.now()}`;
/** Long enough that CURRENT_TIMESTAMP (transaction start) is observably later. */
const DELAY_MS = 50;
let projectId: string;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** FAIL LOUD on a tool error so an unchanged row is never mistaken for a passing assertion. */
async function viaPublicTool(toolName: string, rawArgs: any): Promise<any> {
  const res = await routeExecutor(toolName, validateToolArguments(toolName, rawArgs));
  if (res?.isError) {
    throw new Error(`${toolName} FAILED: ${res.content?.[0]?.text ?? JSON.stringify(res)}`);
  }
  return res;
}

async function makeTask(status = 'todo'): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status)
     VALUES ($1, 'started_at transition-only fuse', 'general', 'medium', $2) RETURNING id`,
    [projectId, status]);
  return r.rows[0].id;
}

/** started_at as an ISO string (ms precision from pg Date) plus the raw text for byte-identity. */
async function readStartedAt(id: string): Promise<{ status: string; text: string | null }> {
  const r = await db.query(`SELECT status, started_at::text AS text FROM tasks WHERE id = $1`, [id]);
  return r.rows[0];
}

type Mover = (id: string, fields: Record<string, unknown>) => Promise<any>;
const PATHS: Array<[string, Mover]> = [
  ['task_update (single)', (id, f) => viaPublicTool('task_update', { projectId, taskId: id, ...f })],
  ['task_bulk_update (bulk)', (id, f) => viaPublicTool('task_bulk_update', { projectId, task_ids: [id], ...f })],
];

beforeAll(async () => {
  const p = await db.query(
    `INSERT INTO projects (name, description) VALUES ($1, 'started_at transition-only contract') RETURNING id`,
    [PROJ_NAME]);
  projectId = p.rows[0].id;
});

afterAll(async () => {
  await db.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
});

describe.each(PATHS)('%s', (_name, move) => {
  test('todo -> in_progress stamps started_at', async () => {
    const id = await makeTask('todo');
    expect((await readStartedAt(id)).text).toBeNull();
    await move(id, { status: 'in_progress' });
    const row = await readStartedAt(id);
    expect(row.status).toBe('in_progress');
    expect(row.text).not.toBeNull();
  });

  test('a second in_progress save after a delay leaves started_at byte-identical', async () => {
    const id = await makeTask('todo');
    await move(id, { status: 'in_progress' });
    const first = (await readStartedAt(id)).text;
    await sleep(DELAY_MS);
    await move(id, { status: 'in_progress' });
    expect((await readStartedAt(id)).text, 're-save moved started_at').toBe(first);
    await sleep(DELAY_MS);
    await move(id, { status: 'in_progress', priority: 'high' });
    expect((await readStartedAt(id)).text, 're-save with other field changes moved started_at').toBe(first);
  });

  test('in_progress -> blocked -> in_progress stamps a NEW started_at', async () => {
    const id = await makeTask('todo');
    await move(id, { status: 'in_progress' });
    const first = (await readStartedAt(id)).text;
    await sleep(DELAY_MS);
    await move(id, { status: 'blocked', blockedOn: 'external' });
    expect((await readStartedAt(id)).text).toBe(first);
    await sleep(DELAY_MS);
    await move(id, { status: 'in_progress' });
    const second = (await readStartedAt(id)).text;
    expect(second).not.toBeNull();
    expect(second, 'fresh transition did not re-stamp').not.toBe(first);
    expect(new Date(second!).getTime()).toBeGreaterThan(new Date(first!).getTime());
  });
});
