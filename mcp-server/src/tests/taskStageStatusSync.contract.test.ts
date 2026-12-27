/**
 * `tasks.stage` <-> `tasks.status` SYNC contract test, run against the live trigger.
 *
 * Asserts the trigger's four required cases, plus the FIRING-ORDER property: a stage='merged'
 * write must stamp `closed_at` AND `completed_at` in the SAME statement, which only happens if the
 * completed_at / closed_at triggers see the FINAL status this trigger computed — i.e.
 * tasks_stage_status_sync genuinely runs BEFORE them.
 *
 * Also pins: a blocked task is never minted into `ready` (a non-pickable row in the pick lane),
 * a cancel always nulls the stage (SQL and tool surface), blocking a claimed task still resumes
 * at `claimed`, and a stage derived from status=todo is `draft`, never `ready`.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { validateToolArguments } from '../middleware/validation.js';

const STAMP = Date.now();
const PROJ_NAME = `task-stage-sync-${STAMP}`;
let projectId: string;

async function viaPublicTool(toolName: string, rawArgs: any, handler: (a: any) => Promise<any>) {
  const validated = validateToolArguments(toolName, rawArgs);
  return handler(validated);
}

/** ids returned by task_list, at the TOOL surface (validate -> handleList). */
async function listReadyIds(pid: string): Promise<string[]> {
  const resp: any = await viaPublicTool(
    'task_list', { projectId: pid, stage: 'ready', limit: 100 },
    (a) => tasksRoutes.handleList(a),
  );
  return (resp?.structuredContent?.results ?? []).map((r: any) => r.id);
}

async function makeTask(status: string, stage?: string): Promise<string> {
  const cols = ['project_id', 'title', 'type', 'priority', 'status'];
  const vals: any[] = [projectId, 'stage sync fuse', 'general', 'medium', status];
  if (stage !== undefined) { cols.push('stage'); vals.push(stage); }
  const placeholders = vals.map((_, i) => `$${i + 1}`).join(', ');
  const res = await db.query(
    `INSERT INTO tasks (${cols.join(', ')}) VALUES (${placeholders}) RETURNING id`,
    vals,
  );
  return res.rows[0].id;
}

async function readRow(id: string) {
  const r = await db.query(
    `SELECT stage, status, closed_at, completed_at FROM tasks WHERE id = $1`, [id]);
  return r.rows[0] as {
    stage: string | null; status: string;
    closed_at: Date | null; completed_at: Date | null;
  };
}

beforeAll(async () => {
  const p = await db.query(
    `INSERT INTO projects (name, description) VALUES ($1, 'stage sync contract') RETURNING id`,
    [PROJ_NAME]);
  projectId = p.rows[0].id;
});

afterAll(async () => {
  await db.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
});

describe('tasks_stage_status_sync', () => {
  test('CASE 1: stage=merged sets status=completed AND closed_at (firing-order proof)', async () => {
    const id = await makeTask('todo');
    await db.query(`UPDATE tasks SET stage = 'merged' WHERE id = $1`, [id]);
    const row = await readRow(id);
    expect(row.stage).toBe('merged');
    expect(row.status).toBe('completed');
    // Only true if 098's trigger saw the FINAL status this trigger computed — a fire-order
    // regression (e.g. renaming this trigger to carry a `trg_` prefix) would leave these NULL.
    expect(row.closed_at).not.toBeNull();
    expect(row.completed_at).not.toBeNull();
  });

  test('CASE 2: status=completed (legacy writer) sets stage=merged', async () => {
    const id = await makeTask('todo');
    await db.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [id]);
    const row = await readRow(id);
    expect(row.stage).toBe('merged');
    expect(row.status).toBe('completed');
  });

  test('CASE 3: status=blocked preserves stage', async () => {
    const id = await makeTask('in_progress', 'claimed');
    await db.query(`UPDATE tasks SET status = 'blocked' WHERE id = $1`, [id]);
    const row = await readRow(id);
    expect(row.stage).toBe('claimed'); // untouched by the override status
    expect(row.status).toBe('blocked'); // honored verbatim
  });

  test('CASE 4: clearing a block with status=todo derives draft (migration 107), not ready', async () => {
    const id = await makeTask('in_progress', 'claimed');
    await db.query(`UPDATE tasks SET status = 'blocked' WHERE id = $1`, [id]);
    expect((await readRow(id)).stage).toBe('claimed');
    // Clearing the block via an explicit status write is a legacy status-only write (rule c):
    // stage is derived from the NEW status.
    await db.query(`UPDATE tasks SET status = 'todo' WHERE id = $1`, [id]);
    const row = await readRow(id);
    expect(row.stage).toBe('draft');
    expect(row.status).toBe('todo');
  });

  test('INSERT with neither stage nor status derives stage=draft for status=todo (rule d, migration 107)', async () => {
    const id = await makeTask('todo');
    const row = await readRow(id);
    expect(row.stage).toBe('draft');
    expect(row.status).toBe('todo');
  });

  test('INSERT born completed derives stage=merged', async () => {
    const id = await makeTask('completed');
    const row = await readRow(id);
    expect(row.stage).toBe('merged');
    expect(row.status).toBe('completed');
  });

  test('INSERT with an explicit stage overrides the derived status', async () => {
    const id = await makeTask('todo', 'claimed');
    const row = await readRow(id);
    expect(row.stage).toBe('claimed');
    expect(row.status).toBe('in_progress');
  });

  test('status=cancelled ALWAYS clears stage to NULL (migration 103)', async () => {
    const id = await makeTask('todo');
    await db.query(`UPDATE tasks SET status = 'cancelled' WHERE id = $1`, [id]);
    const row = await readRow(id);
    expect(row.status).toBe('cancelled');
    // Pre-103, rule (a)'s carve-out left stage untouched on this UPDATE (this row had
    // stage='ready' from its INSERT default and would have stayed 'ready') — contradicting
    // the column's own comment ("or NULL for a cancelled task"). 103 makes cancel always null
    // the stage, on INSERT or UPDATE alike, matching that documented contract.
    expect(row.stage).toBeNull();
  });

  test('stage wins when BOTH stage and status are supplied in the same UPDATE', async () => {
    const id = await makeTask('todo');
    await db.query(`UPDATE tasks SET stage = 'evidence', status = 'todo' WHERE id = $1`, [id]);
    const row = await readRow(id);
    expect(row.stage).toBe('evidence');
    expect(row.status).toBe('in_progress'); // derived from stage, NOT the supplied 'todo'
  });

  test('a re-save that touches neither stage nor status leaves both untouched', async () => {
    const id = await makeTask('todo', 'draft');
    await db.query(`UPDATE tasks SET priority = 'high' WHERE id = $1`, [id]);
    const row = await readRow(id);
    expect(row.stage).toBe('draft');
    expect(row.status).toBe('todo');
  });
});

describe('blocked never mints ready; cancel clears stage', () => {
  const PROJ_NAME_2 = `task-stage-sync-b-${STAMP}`;
  let projectId2: string;

  async function makeTaskIn(pid: string, status: string, stage?: string): Promise<string> {
    const cols = ['project_id', 'title', 'type', 'priority', 'status'];
    const vals: any[] = [pid, 'stage sync fuse (103)', 'general', 'medium', status];
    if (stage !== undefined) { cols.push('stage'); vals.push(stage); }
    const placeholders = vals.map((_, i) => `$${i + 1}`).join(', ');
    const res = await db.query(
      `INSERT INTO tasks (${cols.join(', ')}) VALUES (${placeholders}) RETURNING id`,
      vals,
    );
    return res.rows[0].id;
  }

  beforeAll(async () => {
    const p = await db.query(
      `INSERT INTO projects (name, description) VALUES ($1, 'stage sync contract, second project') RETURNING id`,
      [PROJ_NAME_2]);
    projectId2 = p.rows[0].id;
  });

  afterAll(async () => {
    await db.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId2]);
    await db.query(`DELETE FROM projects WHERE id = $1`, [projectId2]);
  });

  // ── (1) A blocked row's stage is never MINTED as `ready` ──────────────────────────────
  test('(1) INSERT status=blocked with no stage mints draft, NOT ready', async () => {
    const id = await makeTask('blocked');
    const row = await readRow(id);
    expect(row.stage).toBe('draft');
    expect(row.stage).not.toBe('ready');
    expect(row.status).toBe('blocked');
  });

  // ── (2) cancel clears stage ────────────────────────────────────────────────────────────
  test('(2) UPDATE to status=cancelled from stage=ready sets stage NULL, status stays cancelled', async () => {
    const id = await makeTask('todo', 'ready');
    await db.query(`UPDATE tasks SET status = 'cancelled' WHERE id = $1`, [id]);
    const row = await readRow(id);
    expect(row.stage).toBeNull();
    expect(row.status).toBe('cancelled');
  });

  // ── (3) tool-surface proof: cancelled never shows up under stage=ready ────────────────
  test('(3) task_list stage=ready does NOT return a cancelled row (tool surface)', async () => {
    const id = await makeTask('todo', 'ready');
    expect(await listReadyIds(projectId)).toContain(id);
    await db.query(`UPDATE tasks SET status = 'cancelled' WHERE id = $1`, [id]);
    const ids = await listReadyIds(projectId);
    expect(ids).not.toContain(id);
  });

  // ── (4) THE PICKER-FACING ASSERTION — a blocked task never surfaces as pickable ───────
  test('(4) task_list stage=ready does NOT return a blocked task, in any project', async () => {
    const idA = await makeTask('blocked');
    const idB = await makeTaskIn(projectId2, 'blocked');
    const idsA = await listReadyIds(projectId);
    const idsB = await listReadyIds(projectId2);
    expect(idsA).not.toContain(idA);
    expect(idsB).not.toContain(idB);
  });

  // ── (5) THE CARVE-OUT CONTROL ──────────────────────────────────────────────────────────
  test('(5) blocking a claimed task keeps stage=claimed; unblocking resumes at claimed, not ready', async () => {
    const id = await makeTask('in_progress', 'claimed');
    await db.query(`UPDATE tasks SET status = 'blocked' WHERE id = $1`, [id]);
    const blockedRow = await readRow(id);
    expect(blockedRow.stage).toBe('claimed'); // carve-out: untouched by the override status
    expect(blockedRow.status).toBe('blocked');

    await db.query(`UPDATE tasks SET status = 'in_progress' WHERE id = $1`, [id]);
    const resumedRow = await readRow(id);
    expect(resumedRow.stage).toBe('claimed');
    expect(resumedRow.stage).not.toBe('ready');
    expect(resumedRow.status).toBe('in_progress');
  });
});

describe('a stage derived from status=todo is draft, never ready', () => {
  const COMPLETE_PUNCH = {
    doneWhen: [{ text: 'it works', owner: 'lane', proof: 'a test' }],
    proofKind: 'test',
  };

  async function createViaTool(args: Record<string, unknown>) {
    return viaPublicTool(
      'task_create', { projectId, title: 'an earlier change create', ...args },
      (a) => tasksRoutes.handleCreate(a),
    );
  }

  // ── (1) create with no stage, no status ───────────────────────────────────────────────
  test('(1) task_create with NO stage and NO status is stored at stage=draft, status=todo', async () => {
    const resp: any = await createViaTool({});
    const id = resp.structuredContent?.task?.id as string;
    expect(id).toBeTruthy();
    const row = await readRow(id);
    expect(row.stage).toBe('draft');
    expect(row.stage).not.toBe('ready');
    expect(row.status).toBe('todo');
    expect(await listReadyIds(projectId)).not.toContain(id);
  });

  // ── (2) reopen ─────────────────────────────────────────────────────────────────────────
  test('(2) status-only todo on a merged task reopens to draft; in_progress/completed keep their mapping', async () => {
    const id = await makeTask('todo', 'merged');
    expect((await readRow(id)).status).toBe('completed');
    await db.query(`UPDATE tasks SET status = 'todo' WHERE id = $1`, [id]);
    let row = await readRow(id);
    expect(row.stage).toBe('draft');
    expect(row.status).toBe('todo');

    await db.query(`UPDATE tasks SET status = 'in_progress' WHERE id = $1`, [id]);
    row = await readRow(id);
    expect(row.stage).toBe('claimed');
    expect(row.status).toBe('in_progress');

    await db.query(`UPDATE tasks SET status = 'completed' WHERE id = $1`, [id]);
    row = await readRow(id);
    expect(row.stage).toBe('merged');
    expect(row.status).toBe('completed');
  });

  // ── (3) controls ───────────────────────────────────────────────────────────────────────
  test('(3a) control: stage=ready with a missing punch is still refused PUNCH_INCOMPLETE and writes nothing', async () => {
    const title = `an earlier change refused ${STAMP}`;
    const resp: any = await createViaTool({ title, stage: 'ready' });
    expect(resp.isError).toBe(true);
    expect(resp.structuredContent?.code).toBe('PUNCH_INCOMPLETE');
    const n = await db.query(
      `SELECT count(*)::int AS n FROM tasks WHERE project_id = $1 AND title = $2`, [projectId, title]);
    expect(n.rows[0].n).toBe(0);
  });

  test('(3b) control: stage=ready with a complete punch lands at stage=ready, status=todo', async () => {
    const resp: any = await createViaTool({ stage: 'ready', metadata: { punch: COMPLETE_PUNCH } });
    const id = resp.structuredContent?.task?.id as string;
    const row = await readRow(id);
    expect(row.stage).toBe('ready');
    expect(row.status).toBe('todo');
  });
});
