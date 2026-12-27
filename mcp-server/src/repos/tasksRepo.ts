/**
 * tasksRepo — SQL home of the statements task_update (TasksHandler.updateTaskStatus) issues.
 * Every function takes a REQUIRED Queryable first (no default, so a unit of work cannot reach
 * for the process pool by accident) and reads no env: the embedding column is passed in by the
 * caller. The SQL text is moved verbatim from the handler.
 *
 *   readTaskGateRow        — the existing-row read the pre-write gates judge the merged state on.
 *   updateTaskReturning    — the single (claim-fenced) UPDATE ... RETURNING.
 *   setTaskEmbedding       — the re-embed write.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

export interface TaskGateRow {
  title: string;
  metadata: Record<string, any> | null;
  stage: string | null;
  status: string;
}

export async function readTaskGateRow(q: Queryable, taskId: string): Promise<TaskGateRow | undefined> {
  const existing = await q.query(
    'SELECT title, metadata, stage, status FROM tasks WHERE id = $1',
    [taskId],
  );
  return existing.rows[0];
}

export async function updateTaskReturning(
  q: Queryable,
  stmt: { setClauses: string[]; taskIdIndex: number; fenceClause: string; params: any[] },
): Promise<{ rowCount: number; rows: any[] }> {
  const updateResult = await q.query(
    `UPDATE tasks SET ${stmt.setClauses.join(', ')} WHERE id = $${stmt.taskIdIndex}${stmt.fenceClause}
                 RETURNING id, title, description, tags, type, priority, project_id, status, stage`,
    stmt.params,
  );
  return { rowCount: updateResult.rowCount ?? 0, rows: updateResult.rows };
}

export async function setTaskEmbedding(
  q: Queryable,
  embedColumn: string,
  literal: string | null,
  taskId: string,
): Promise<void> {
  await q.query(
    `UPDATE tasks SET ${embedColumn} = $1::vector WHERE id = $2`,
    [literal, taskId],
  );
}

/*
 * task_bulk_update (TasksHandler.bulkUpdateTasks) statements, moved verbatim from the handler.
 *   readBulkStageRows       — the pre-read of stage/status/metadata the stage and merge rules judge.
 *   readBulkGateRows        — the pre-read of title/metadata the lane completeness gate judges.
 *   findExistingTaskIds     — which of the requested ids exist.
 *   findTaskIdsOutsideProject — which of the requested ids belong to another project.
 *   findLiveClaimedTaskIds  — which of the requested ids carry a live claim (the fence probe).
 *   bulkUpdateTasksReturning — the single (claim-fenced) UPDATE ... WHERE id = ANY(...).
 */
export interface BulkStageRow {
  id: string;
  stage: string | null;
  status: string;
  metadata: Record<string, any> | null;
}

export interface BulkGateRow {
  id: string;
  title: string;
  metadata: Record<string, any> | null;
}

export async function readBulkStageRows(q: Queryable, taskIds: string[]): Promise<BulkStageRow[]> {
  const cur = await q.query('SELECT id, stage, status, metadata FROM tasks WHERE id = ANY($1)', [taskIds]);
  return cur.rows;
}

export async function readBulkGateRows(q: Queryable, taskIds: string[]): Promise<BulkGateRow[]> {
  const rows = await q.query(
    'SELECT id, title, metadata FROM tasks WHERE id = ANY($1)',
    [taskIds],
  );
  return rows.rows;
}

export async function findExistingTaskIds(q: Queryable, taskIds: string[]): Promise<string[]> {
  const existenceCheck = await q.query(
    'SELECT id FROM tasks WHERE id = ANY($1)',
    [taskIds],
  );
  return existenceCheck.rows.map((row: { id: string }) => row.id);
}

export async function findTaskIdsOutsideProject(
  q: Queryable,
  taskIds: string[],
  projectId: string,
): Promise<string[]> {
  const projectCheck = await q.query(
    'SELECT id FROM tasks WHERE id = ANY($1) AND project_id != $2',
    [taskIds, projectId],
  );
  return projectCheck.rows.map((row: { id: string }) => row.id);
}

export async function findLiveClaimedTaskIds(q: Queryable, taskIds: string[]): Promise<string[]> {
  const held = await q.query(
    `SELECT id::text AS id, claim_actor, claim_expires_at
                       FROM tasks
                      WHERE id = ANY($1) AND claim_id IS NOT NULL AND claim_expires_at > now()`,
    [taskIds],
  );
  return held.rows.map((r: { id: string }) => r.id);
}

export async function bulkUpdateTasksReturning(
  q: Queryable,
  stmt: { setClauses: string[]; idsIndex: number; fenced: boolean; params: any[] },
): Promise<{ rows: any[] }> {
  const updateQuery = `
                UPDATE tasks
                SET ${stmt.setClauses.join(', ')}
                WHERE id = ANY($${stmt.idsIndex})${
                    stmt.fenced ? ' AND (claim_id IS NULL OR claim_expires_at <= now())' : ''
                }
                RETURNING id, title, description, tags, project_id
            `;
  const updateResult = await q.query(updateQuery, stmt.params);
  return { rows: updateResult.rows };
}

/*
 * task_create / task_details / task_delete / task_restore statements (TasksHandler.createTask,
 * getTaskById, archiveTask, restoreTask), moved verbatim from the handler. The claim checks,
 * the fence / clearStaleClaim fragment choice, tag handling, embedding and result shaping stay
 * in the handler; the repo only runs the text it is handed.
 *   projectExists        — the project-exists probe createTask runs before anything else.
 *   insertTaskReturning  — the INSERT ... RETURNING * (embedding column passed in by the caller).
 *   selectTaskById       — the project-scoped read that includes archived rows.
 *   archiveTaskReturning — the (claim-fenced) archive UPDATE.
 *   probeTaskForArchive  — the follow-up read that tells "claim refused" from "already archived".
 *   restoreTaskReturning — the restore UPDATE (clears a stale claim when the caller says so).
 *   probeTaskExists      — the follow-up read restore uses to tell "unknown" from "not archived".
 */
export async function projectExists(q: Queryable, projectId: string): Promise<boolean> {
  const found = await q.query(
    'SELECT 1 FROM projects WHERE id = $1',
    [projectId],
  );
  return found.rows.length > 0;
}

export async function insertTaskReturning(
  q: Queryable,
  stmt: {
    embedColumn: string;
    extraColSql: string;
    extraValSql: string;
    params: unknown[];
  },
): Promise<any> {
  const result = await q.query(
    `INSERT INTO tasks
                 (project_id, session_id, title, description, type, priority, status, assigned_to, created_by, tags, dependencies, metadata, ${stmt.embedColumn}${stmt.extraColSql})
                 VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'todo'), $8, $9, $10, $11, $12, $13::vector${stmt.extraValSql})
                 RETURNING *`,
    stmt.params,
  );
  return result.rows[0];
}

export async function selectTaskById(q: Queryable, taskId: string, projectId: string): Promise<any | undefined> {
  const result = await q.query(
    `SELECT * FROM tasks WHERE id = $1 AND project_id = $2`,
    [taskId, projectId],
  );
  return result.rows[0];
}

export async function archiveTaskReturning(
  q: Queryable,
  taskId: string,
  projectId: string,
  fenceClause: string,
): Promise<{ id: string; archived_at: string | Date } | undefined> {
  const updated = await q.query(
    `UPDATE tasks SET archived_at = now()
             WHERE id = $1 AND project_id = $2 AND archived_at IS NULL${fenceClause}
             RETURNING id::text AS id, archived_at`,
    [taskId, projectId],
  );
  return updated.rows[0];
}

export interface ArchiveProbeRow {
  id: string;
  archived_at: string | Date | null;
  claim_actor: string | null;
  claim_expires_at: string | Date | null;
  claim_live: boolean;
}

export async function probeTaskForArchive(
  q: Queryable,
  taskId: string,
  projectId: string,
): Promise<ArchiveProbeRow | undefined> {
  const probe = await q.query(
    `SELECT id::text AS id, archived_at, claim_actor, claim_expires_at,
                    (claim_id IS NOT NULL AND claim_expires_at > now()) AS claim_live
               FROM tasks WHERE id = $1 AND project_id = $2`,
    [taskId, projectId],
  );
  return probe.rows[0];
}

export async function restoreTaskReturning(
  q: Queryable,
  taskId: string,
  projectId: string,
  clearStaleClaim: string,
): Promise<{ id: string } | undefined> {
  const updated = await q.query(
    `UPDATE tasks SET archived_at = NULL${clearStaleClaim}
             WHERE id = $1 AND project_id = $2 AND archived_at IS NOT NULL
             RETURNING id::text AS id`,
    [taskId, projectId],
  );
  return updated.rows[0];
}

export async function probeTaskExists(q: Queryable, taskId: string, projectId: string): Promise<{ id: string } | undefined> {
  const probe = await q.query(
    `SELECT id::text AS id FROM tasks WHERE id = $1 AND project_id = $2`,
    [taskId, projectId],
  );
  return probe.rows[0];
}

/** task_claim, punch-loop-off guard: is this task a punch (carries the metadata key)? */
export async function readTaskPunchProbe(
  q: Queryable,
  taskId: string,
  punchMetadataKey: string,
): Promise<{ is_punch: boolean } | undefined> {
  const kind = await q.query(
    `SELECT (metadata ? $2) AS is_punch FROM tasks WHERE id = $1`,
    [taskId, punchMetadataKey]);
  return kind.rows[0];
}

/** task_claim, entry-rule read: the stored stage plus the punch flag. */
export async function readTaskStageAndPunchProbe(
  q: Queryable,
  taskId: string,
  punchMetadataKey: string,
): Promise<{ stage: string | null; is_punch: boolean } | undefined> {
  const cur = await q.query(
    `SELECT stage, (metadata ? $2) AS is_punch FROM tasks WHERE id = $1`,
    [taskId, punchMetadataKey]);
  return cur.rows[0];
}

/** task_update, worked-here before-read: the stored status and stage before the write. */
export async function readTaskStatusAndStage(
  q: Queryable,
  taskId: string,
): Promise<{ status: string; stage: string | null } | undefined> {
  const before = await q.query('SELECT status, stage FROM tasks WHERE id = $1', [taskId]);
  return before.rows[0];
}

/** task_update, tag re-read for edge minting: the NORMALIZED stored tags. */
export async function readTaskTags(
  q: Queryable,
  taskId: string,
): Promise<{ tags: string[] | null } | undefined> {
  const stored = await q.query('SELECT tags FROM tasks WHERE id = $1', [taskId]);
  return stored.rows[0];
}

/** The title of one task by id (undefined when the row is absent). */
export async function readTaskTitle(q: Queryable, taskId: string): Promise<string | undefined> {
  const r = await q.query('SELECT title FROM tasks WHERE id = $1', [taskId]);
  return r.rows[0]?.title;
}

/** Titles of many tasks by id, one query (rows for absent ids are simply not returned). */
export async function readTaskTitlesByIds(
  q: Queryable,
  taskIds: readonly string[]
): Promise<{ id: string; title: string | null }[]> {
  const r = await q.query(`SELECT id::text AS id, title FROM tasks WHERE id = ANY($1::uuid[])`, [
    taskIds,
  ]);
  return r.rows;
}
