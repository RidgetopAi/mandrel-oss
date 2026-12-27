/**
 * handoffStampRepo — the ONLY SQL home of the handoff staleness stamp's id-keyed task read
 * (W3.3). Every function takes a REQUIRED Queryable first (no default) and reads no env.
 * Moved verbatim out of services/handoffStamp.ts: same SQL text, same parameters.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The two columns the stamp decides on: live status, or the deleted label when archived. */
export interface TaskStampRow {
  status: unknown;
  archived_at: unknown;
}

/** The task's status and archived_at by id, or undefined when no row comes back. */
export async function readTaskStampRow(q: Queryable, taskId: string): Promise<TaskStampRow | undefined> {
  return (
    await q.query(
      `SELECT status, archived_at FROM tasks WHERE id = $1`,
      [taskId],
    )
  ).rows[0];
}
