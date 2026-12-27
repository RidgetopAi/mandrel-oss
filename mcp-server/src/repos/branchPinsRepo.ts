/**
 * branchPinsRepo — the SQL home of `branch_pin`: the `user_branch_pins` rows, and the liveness read
 * that says whether a spine may be pinned. Statement text and parameter order are those of the Command
 * backend's TreeWalker pin service, which this op replaced.
 *
 * `q` is REQUIRED (no default); this module reads no env.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** True when `spineId` is a live (not archived) top-level drawer of `projectId`. */
export async function isPinnableSpine(q: Queryable, spineId: string, projectId: string): Promise<boolean> {
  const found = await q.query(
    `SELECT 1
       FROM branch_membership bm
      WHERE bm.spine_id = $1::uuid
        AND bm.project_id = $2::uuid
        AND NOT EXISTS (SELECT 1 FROM branch_membership s WHERE s.member_id = bm.spine_id)
        AND (
          (bm.spine_type = 'context' AND EXISTS (
            SELECT 1 FROM contexts c WHERE c.id = bm.spine_id AND c.archived_at IS NULL))
          OR (bm.spine_type = 'decision' AND EXISTS (
            SELECT 1 FROM technical_decisions td WHERE td.id = bm.spine_id AND td.archived_at IS NULL))
          OR (bm.spine_type = 'task' AND EXISTS (
            SELECT 1 FROM tasks tk WHERE tk.id = bm.spine_id AND tk.archived_at IS NULL))
        )
      LIMIT 1`,
    [spineId, projectId]
  );
  return found.rows.length > 0;
}

/** Serialise one user's pin writes in one project for the rest of the transaction. */
export async function lockUserPins(q: Queryable, userId: string, projectId: string): Promise<void> {
  await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`tw-pin:${userId}:${projectId}`]);
}

export async function pinExists(q: Queryable, userId: string, projectId: string, spineId: string): Promise<boolean> {
  const r = await q.query(
    'SELECT 1 FROM user_branch_pins WHERE user_id = $1 AND project_id = $2 AND spine_id = $3',
    [userId, projectId, spineId]
  );
  return r.rows.length > 0;
}

export async function countUserPins(q: Queryable, userId: string, projectId: string): Promise<number> {
  const r = await q.query(
    'SELECT count(*)::int AS n FROM user_branch_pins WHERE user_id = $1 AND project_id = $2',
    [userId, projectId]
  );
  return r.rows[0].n as number;
}

export async function insertPin(q: Queryable, userId: string, projectId: string, spineId: string): Promise<void> {
  await q.query(
    'INSERT INTO user_branch_pins (user_id, project_id, spine_id) VALUES ($1, $2, $3)',
    [userId, projectId, spineId]
  );
}

/** Remove the pin; resolves true when a row was removed. */
export async function deletePin(q: Queryable, userId: string, projectId: string, spineId: string): Promise<boolean> {
  const r = await q.query(
    'DELETE FROM user_branch_pins WHERE user_id = $1 AND project_id = $2 AND spine_id = $3',
    [userId, projectId, spineId]
  );
  return (r.rowCount ?? 0) > 0;
}
