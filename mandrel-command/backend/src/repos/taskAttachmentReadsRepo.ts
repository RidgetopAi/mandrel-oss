import type { AttachmentKind } from '../config/taskAttachments';

/**
 * Task-attachment metadata reads for the Command backend.
 *
 * Every function takes a REQUIRED query-capable handle first (no default) and reads no env.
 * The handle type is declared locally so this file imports neither `pg` nor the backend's
 * database connection module.
 */

/** Minimal query-capable handle (a pool or a client satisfies it). */
export interface AttachmentReadsQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** Metadata columns of one task_attachments row, as selected by the list reads. */
export interface AttachmentMetadataRow {
  id: string;
  task_id: string;
  kind: AttachmentKind;
  filename: string;
  mime: string;
  byte_size: number;
  created_by: string | null;
  created_at: Date;
}

/** Attachments of one task, oldest first. */
export async function listAttachmentRowsByTask(db: AttachmentReadsQueryable, taskId: string): Promise<AttachmentMetadataRow[]> {
  const result = await db.query(
    `SELECT id, task_id, kind, filename, mime, byte_size, created_by, created_at
       FROM task_attachments
       WHERE task_id = $1
       ORDER BY created_at ASC`,
    [taskId]
  );
  return result.rows as AttachmentMetadataRow[];
}

/**
 * Attachments for many tasks. `params` is [taskIds, ...scope params]; `scopeClause` is the
 * (possibly empty) predicate fragment built by the caller and appended after the task-id filter.
 */
export async function listAttachmentRowsByTaskIds(
  db: AttachmentReadsQueryable,
  params: unknown[],
  scopeClause: string
): Promise<AttachmentMetadataRow[]> {
  const result = await db.query(
    `SELECT id, task_id, kind, filename, mime, byte_size, created_by, created_at
       FROM task_attachments
       WHERE task_id = ANY($1::uuid[])${scopeClause}
       ORDER BY task_id ASC, created_at ASC`,
    params
  );
  return result.rows as AttachmentMetadataRow[];
}

/** Owning project of an attachment id, or null if the row does not exist. */
export async function findAttachmentProjectId(db: AttachmentReadsQueryable, id: string): Promise<string | null> {
  const result = await db.query('SELECT project_id FROM task_attachments WHERE id = $1', [id]);
  const row = result.rows[0] as { project_id: string } | undefined;
  return row ? row.project_id : null;
}

/** Owning project of a task id, or null if the row does not exist. */
export async function findTaskProjectId(db: AttachmentReadsQueryable, taskId: string): Promise<string | null> {
  const result = await db.query('SELECT project_id FROM tasks WHERE id = $1', [taskId]);
  const row = result.rows[0] as { project_id: string } | undefined;
  return row ? row.project_id : null;
}
