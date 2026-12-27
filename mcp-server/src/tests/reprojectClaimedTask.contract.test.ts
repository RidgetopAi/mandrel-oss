/**
 * REPROJECT x CLAIM AUDIT.
 *
 * THE BUG: config/reprojectConfig.ts classified task_claim_events as 'follows' (restamp
 * project_id with the task), but migration 067 makes that table an IMMUTABLE audit log (a
 * BEFORE UPDATE trigger raises). So every task that had EVER been claimed refused to move:
 * the restamp UPDATE hit the trigger and the whole move rolled back with DATASTORE_ERROR.
 *
 * THE FIX UNDER TEST: the table is 'append-only' — never restamped, trigger untouched —
 * and claim history is read by task_id, so it stays readable from the new project.
 *
 * Everything goes through the PUBLIC tool path (validateToolArguments -> routeExecutor), and
 * the immutability trigger is asserted still ARMED so a "fix" that disabled it cannot pass.
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: zeroEmbedding(), model: 'stub' })),
  },
}));

import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { validateToolArguments } from '../middleware/validation.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';
import { taskClaimService } from '../services/taskClaim.js';

const STAMP = Date.now();
const CONN = `reproject-claim-conn-${STAMP}`;
const A_NAME = `reproject-claim-A-${STAMP}`;
const B_NAME = `reproject-claim-B-${STAMP}`;
let projectA: string;
let projectB: string;

const textOf = (resp: any): string => resp?.content?.map((c: any) => c.text).join('\n') ?? '';
function parseId(resp: any): string {
  const m = textOf(resp).match(/ID:\s*([0-9a-f-]{36})/i);
  if (!m) throw new Error(`Could not parse id from: ${textOf(resp).slice(0, 300)}`);
  return m[1];
}
async function viaTool(toolName: string, rawArgs: any): Promise<any> {
  const validated = validateToolArguments(toolName, rawArgs);
  return routeExecutor(toolName, validated, { connectionId: CONN });
}
/** The audit rows exactly as stored, serialized — "byte-identical" is a string compare. */
async function auditSnapshot(taskId: string): Promise<string> {
  const r = await db.query(
    `SELECT row_to_json(e)::text AS j FROM task_claim_events e WHERE task_id = $1 ORDER BY id`,
    [taskId],
  );
  return JSON.stringify(r.rows.map((x: any) => x.j));
}

describe('project_move_record — a task with claim history moves', () => {
  const SAVED_ENABLED = TASK_CLAIM_CONFIG.enabled;
  beforeAll(async () => {
    TASK_CLAIM_CONFIG.enabled = true;
    for (const [name, set] of [
      [A_NAME, (v: string) => (projectA = v)],
      [B_NAME, (v: string) => (projectB = v)],
    ] as const) {
      const r = await db.query(
        `INSERT INTO projects (name, description) VALUES ($1, 'reproject claim contract') RETURNING id::text AS id`,
        [name],
      );
      set(r.rows[0].id);
    }
  });

  afterAll(async () => {
    TASK_CLAIM_CONFIG.enabled = SAVED_ENABLED;
    try {
      for (const pid of [projectA, projectB]) {
        if (!pid) continue;
        await db.query('DELETE FROM tasks WHERE project_id = $1', [pid]); // cascades the audit rows
        await db.query('DELETE FROM sessions WHERE project_id = $1', [pid]);
        await db.query('DELETE FROM projects WHERE id = $1', [pid]);
      }
    } catch {
      /* best effort */
    }
    await db.end();
  });

  test('M1-M3: claim+release, move A->B, history intact and readable from B, move back', async () => {
    await routeExecutor('project_switch', { project: projectA }, { connectionId: CONN });
    await routeExecutor('branch_close', {}, { connectionId: CONN });
    const taskId = parseId(
      await viaTool('task_create', { title: `claimed mover ${STAMP}`, projectId: projectA }),
    );

    const claimResp = await viaTool('task_claim', { taskId, projectId: projectA });
    expect(textOf(claimResp), 'claim must succeed so audit rows exist').toMatch(/claim/i);
    const claimId =
      claimResp.structuredContent?.claimId ??
      textOf(claimResp).match(/claim(?:Id|_id)?\W+([0-9a-f-]{36})/i)?.[1];
    expect(claimId, `could not parse claimId from: ${textOf(claimResp).slice(0, 300)}`).toBeTruthy();
    await viaTool('task_release', { taskId, projectId: projectA, claimId });

    const before = await auditSnapshot(taskId);
    expect(JSON.parse(before).length, 'precondition: the task has claim history').toBeGreaterThanOrEqual(2);

    // The immutability trigger is armed and stays armed.
    const trg = () => db.query(
      `SELECT tgenabled FROM pg_trigger WHERE tgname = 'trigger_task_claim_events_immutable'`);
    expect((await trg()).rows[0].tgenabled, 'trigger enabled before').toBe('O');

    // M1: the move succeeds (this is the call that died with DATASTORE_ERROR).
    const moved = await viaTool('project_move_record', {
      recordType: 'task', recordId: taskId, toProject: B_NAME,
    });
    expect(moved.structuredContent?.ok, textOf(moved)).toBe(true);
    expect(textOf(moved)).not.toContain('DATASTORE_ERROR');
    const row = await db.query('SELECT project_id::text AS p FROM tasks WHERE id = $1', [taskId]);
    expect(row.rows[0].p, 'task reads back in B').toBe(projectB);
    expect(await auditSnapshot(taskId), 'audit rows byte-identical after the move').toBe(before);
    expect((await trg()).rows[0].tgenabled, 'trigger enabled after').toBe('O');

    // M2: claim history is still returned, read from project B.
    await routeExecutor('project_switch', { project: projectB }, { connectionId: CONN });
    const details = await viaTool('task_details', { taskId, projectId: projectB });
    expect(textOf(details)).toContain(`claimed mover ${STAMP}`);
    const history = await taskClaimService.listEvents(taskId);
    expect(history.length, 'claim history readable by task id after the move').toBe(JSON.parse(before).length);

    // M3: a move is still its own undo.
    const back = await viaTool('project_move_record', {
      recordType: 'task', recordId: taskId, toProject: A_NAME,
    });
    expect(back.structuredContent?.ok, textOf(back)).toBe(true);
    const row2 = await db.query('SELECT project_id::text AS p FROM tasks WHERE id = $1', [taskId]);
    expect(row2.rows[0].p, 'task back in A').toBe(projectA);
    expect(await auditSnapshot(taskId), 'audit rows still byte-identical').toBe(before);
  });
});
