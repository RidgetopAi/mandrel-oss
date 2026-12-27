/**
 * projectDeleteRepo — the sanctioned SQL home for deleting a project row. It takes a REQUIRED
 * Queryable, so the caller decides which transaction it joins (services/projectDeleteUow.ts runs it
 * on a unit-of-work handle). This module reads no env.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { PROJECT_TABLE, PROJECT_ID_COLUMN } from '../services/projectCascade.js';

/**
 * DELETE the project row; every ON DELETE CASCADE child goes with it. Predicated on the SAME
 * table/column the blast-radius survey keys child rows against, so the delete and the thing that
 * measured it cannot come to describe different rows. Returns the number of rows deleted.
 */
export async function deleteProjectRow(q: Queryable, projectId: string): Promise<number> {
  const r = await q.query(`DELETE FROM ${PROJECT_TABLE} WHERE ${PROJECT_ID_COLUMN} = $1`, [projectId]);
  return r.rowCount ?? 0;
}
