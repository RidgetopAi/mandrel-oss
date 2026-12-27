/**
 * boundProjectRepo — the ONLY SQL home of the project-binding lookup behind
 * `boundProjectInForce` (W3.3). Every function takes a REQUIRED Queryable first (no default)
 * and reads no env. Moved verbatim out of services/effectiveProjectScope.ts: same SQL text,
 * same parameters.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The column a binding identifier is matched against; decided by the service, never caller text. */
export type BoundProjectField = 'id' | 'name';

/** The project row a binding resolves to. */
export interface BoundProjectRow {
  id: string;
  name: string;
}

/** The first project whose `field` equals the identifier, or undefined when no row comes back. */
export async function readBoundProject(
  q: Queryable,
  field: BoundProjectField,
  identifier: string,
): Promise<BoundProjectRow | undefined> {
  return (
    await q.query(
      `SELECT id, name FROM projects WHERE ${field} = $1 LIMIT 1`,
      [identifier],
    )
  ).rows[0];
}
