/**
 * artifactRecordRepo — the ONLY SQL home of the artifact record lookup (W3.3). Takes a REQUIRED
 * Queryable first (no default) and reads no env. Moved verbatim out of routes/artifact.routes.ts:
 * same SQL text and parameters. The caller passes the table NAME from its closed list; this
 * module never interpolates caller input beyond it (the needle and project id are parameters).
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** Up to five (id, metadata) rows matching the needle, optionally scoped to one project. */
export async function findArtifactRecordRows(
  q: Queryable,
  table: string,
  exact: boolean,
  needle: string,
  projectId?: string,
): Promise<any[]> {
  const where = exact ? 'id = $1' : "replace(id::text, '-', '') LIKE $1 || '%'";
  const params: unknown[] = [needle];
  let sql = `SELECT id, metadata FROM ${table} WHERE ${where}`;
  if (projectId) {
    params.push(projectId);
    sql += ` AND project_id = $${params.length}`;
  }
  sql += ' LIMIT 5';
  return (await q.query(sql, params)).rows;
}
