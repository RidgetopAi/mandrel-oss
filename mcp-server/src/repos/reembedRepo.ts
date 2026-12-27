/**
 * reembedRepo — the ONLY SQL home of the re-embed backfill's statements: the needs-re-embed
 * page read and its count, the two vector UPDATEs, the stale-or-unknown backlog gauge and the
 * project lookup. Every function takes a REQUIRED Queryable first (no default, so a caller
 * cannot reach for the process pool by accident) and reads no env: the embedding column and
 * the row-selection WHERE arrive as parameters. The SQL text, its interpolated identifiers
 * and its parameter order are moved VERBATIM from services/reembedBackfill.ts; the registry
 * of tables, the predicate builders, the embedding and the per-row bookkeeping stay there.
 */
import type { QueryResult } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE } from '../services/contextEmbedHash.js';

/** The needs-re-embed rows of one table (page), in the spec's order, optionally capped. */
export function readReembedPage(
  db: Queryable,
  table: string,
  selectColumns: string,
  whereSql: string,
  orderBy: string,
  limitSql: string,
  params: any[],
): Promise<QueryResult> {
  return db.query(
    `SELECT ${selectColumns} FROM ${table} WHERE ${whereSql} ORDER BY ${orderBy}${limitSql}`,
    params,
  );
}

/**
 * How many rows the WHERE selects.
 *
 * SOFT-DELETE-EXEMPT: the self-heal backlog count must include archived rows — they keep embeddings and are re-embedded too
 */
export async function countReembedRows(
  db: Queryable,
  table: string,
  whereSql: string,
  params: any[],
): Promise<number> {
  const r = await db.query(`SELECT count(*) AS n FROM ${table} WHERE ${whereSql}`, params);
  return Number(r.rows[0].n);
}

/**
 * Stamp the vector AND both staleness hashes in ONE statement. The WHERE re-checks the inputs
 * the text was built from: a concurrent edit makes it match 0 rows.
 */
export function updateVectorWithHashes(
  db: Queryable,
  table: string,
  col: string,
  vec: string,
  id: string,
  hash: string,
  content: unknown,
  contextType: unknown,
  tags: unknown,
): Promise<QueryResult> {
  return db.query(
    `UPDATE ${table} SET ${col} = $1::vector, embedded_hash = $3, content_hash = $3
               WHERE id = $2 AND content IS NOT DISTINCT FROM $4 AND context_type IS NOT DISTINCT FROM $5
                 AND tags IS NOT DISTINCT FROM $6::text[]`,
    [vec, id, hash, content, contextType, tags],
  );
}

/** Stamp the vector on a table without the hash pair. */
export function updateVector(
  db: Queryable,
  table: string,
  col: string,
  vec: string,
  id: string,
): Promise<QueryResult> {
  return db.query(`UPDATE ${table} SET ${col} = $1::vector WHERE id = $2`, [vec, id]);
}

/**
 * Rows STILL stale-or-unknown in a hash-pair table.
 *
 * SOFT-DELETE-EXEMPT: the stale+unknown backlog gauge counts archived rows too, matching what the sweep re-embeds
 */
export async function countStaleUnknown(db: Queryable, table: string): Promise<number> {
  const r = await db.query(
    `SELECT count(*) AS n FROM ${table} WHERE ${CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE}`,
  );
  return Number(r.rows[0].n);
}

/** A project's id by its UUID text. */
export function findProjectIdById(db: Queryable, project: string): Promise<QueryResult> {
  return db.query('SELECT id FROM projects WHERE id::text = $1', [project]);
}

/** A project's id by its name. */
export function findProjectIdByName(db: Queryable, project: string): Promise<QueryResult> {
  return db.query('SELECT id FROM projects WHERE name = $1', [project]);
}
