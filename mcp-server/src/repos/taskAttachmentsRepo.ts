/**
 * taskAttachmentsRepo — the sanctioned SQL home for `task_attachments` metadata statements used
 * by the attachment ops. Every function takes a REQUIRED Queryable first (no default, so a caller
 * inside a unit of work cannot reach for the process pool by accident). The BYTES are not here:
 * they move through the BlobStore port (infra/db/inRowBlobStore.ts).
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

export interface AttachmentRow {
  id: string;
  task_id: string;
  project_id: string;
  kind: string;
  filename: string;
  mime: string;
  byte_size: number;
  created_by: string | null;
  created_at: Date;
}

const COLUMNS = 'id, task_id, project_id, kind, filename, mime, byte_size, created_by, created_at';

export interface NewAttachment {
  taskId: string;
  projectId: string;
  kind: string;
  filename: string;
  mime: string;
  byteSize: number;
  createdBy: string | null;
}

/** True when the task exists in the named project. */
export async function taskExistsInProject(q: Queryable, taskId: string, projectId: string): Promise<boolean> {
  const r = await q.query('SELECT 1 FROM tasks WHERE id = $1 AND project_id = $2', [taskId, projectId]);
  return r.rowCount === 1;
}

/** INSERT the metadata row. `data` starts as an empty bytea (the column is NOT NULL); BlobStore.put writes the bytes next. */
export async function insertAttachmentRow(q: Queryable, a: NewAttachment): Promise<AttachmentRow> {
  const r = await q.query<AttachmentRow>(
    `INSERT INTO task_attachments (task_id, project_id, kind, filename, mime, byte_size, data, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, '\\x'::bytea, $7)
     RETURNING ${COLUMNS}`,
    [a.taskId, a.projectId, a.kind, a.filename, a.mime, a.byteSize, a.createdBy]
  );
  return r.rows[0];
}

/** One attachment's metadata (never the bytes), optionally restricted to a project. */
export async function findAttachmentRow(q: Queryable, id: string, projectId: string | null): Promise<AttachmentRow | null> {
  const r = await q.query<AttachmentRow>(
    `SELECT ${COLUMNS} FROM task_attachments WHERE id = $1 AND ($2::uuid IS NULL OR project_id = $2::uuid)`,
    [id, projectId]
  );
  return r.rows[0] ?? null;
}

/** DELETE the row (project-scoped); returns it, or null when nothing matched. */
export async function deleteAttachmentRow(q: Queryable, id: string, projectId: string): Promise<AttachmentRow | null> {
  const r = await q.query<AttachmentRow>(
    `DELETE FROM task_attachments WHERE id = $1 AND project_id = $2 RETURNING ${COLUMNS}`,
    [id, projectId]
  );
  return r.rows[0] ?? null;
}
