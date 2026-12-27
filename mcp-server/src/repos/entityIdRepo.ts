/**
 * entityIdRepo — the ONLY SQL home of short-id / full-id resolution against the record
 * tables: the prefix read (with its label columns), the full-uuid existence read and the
 * cross-project probe. Every function takes a REQUIRED Queryable first (no default, so a
 * caller cannot reach for the process pool by accident) and reads no env. The SQL text, its
 * interpolated identifiers and its parameter order are moved VERBATIM from
 * utils/idResolver.ts; the table and label columns arrive as parameters taken from that
 * module's entity registry, never from caller input. Shape validation, the three-case
 * contract, every error and the best-effort catch stay in the resolver.
 */
import type { QueryResult } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** Up to 25 rows whose id starts with `shortId`, optionally scoped to one project. */
export function readIdsByPrefix(
  db: Queryable,
  table: string,
  labelColumns: readonly string[],
  shortId: string,
  projectId?: string,
): Promise<QueryResult> {
  const params: any[] = [shortId];
  let sql =
    `SELECT id::text AS id, ${labelColumns.join(', ')} ` +
    `FROM ${table} WHERE id::text LIKE $1 || '%'`;
  if (projectId) {
    params.push(projectId);
    sql += ` AND project_id = $${params.length}`;
  }
  sql += ` LIMIT 25`;
  return db.query(sql, params);
}

/** The indexed primary-key existence read of a full uuid, optionally project-scoped. */
export function readIdExists(
  db: Queryable,
  table: string,
  id: string,
  projectId?: string,
): Promise<QueryResult> {
  const params: any[] = [id];
  let sql = `SELECT id::text AS id FROM ${table} WHERE id = $1`;
  if (projectId) {
    params.push(projectId);
    sql += ` AND project_id = $${params.length}`;
  }
  return db.query(sql, params);
}

/** Rows matching an id (exact) or id prefix across ALL projects, with each row's project name. */
export function readCrossProjectRows(
  db: Queryable,
  table: string,
  match: 'exact' | 'prefix',
  param: string,
): Promise<QueryResult> {
  const where = match === 'exact' ? `e.id = $1` : `e.id::text LIKE $1 || '%'`;
  return db.query(
    `SELECT e.id::text AS id, e.project_id::text AS project_id, p.name AS project_name
         FROM ${table} e LEFT JOIN projects p ON p.id = e.project_id
        WHERE ${where} LIMIT 25`,
    [param],
  );
}
