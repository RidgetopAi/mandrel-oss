/**
 * spineLivenessRepo — the ONLY SQL home of the spine liveness read (W3.3). Every function takes
 * a REQUIRED Queryable first (no default) and reads no env. Moved verbatim out of
 * services/spineResolver.ts: same SQL text, same parameters. The caller passes the table NAME
 * (chosen from its total SPINE_TABLES map); this module never interpolates caller input beyond it.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The one column liveness decides on. */
export interface SpineLivenessRow {
  archived: unknown;
}

/** Whether the spine record is archived, or undefined when no row comes back. */
export async function readSpineLivenessRow(
  q: Queryable,
  table: string,
  spineId: string,
): Promise<SpineLivenessRow | undefined> {
  return (
    await q.query(
      `SELECT archived_at IS NOT NULL AS archived FROM ${table} WHERE id = $1 LIMIT 1`,
      [spineId],
    )
  ).rows[0];
}
