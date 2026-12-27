/**
 * edgeReadsRepo — the ONLY SQL home of the polymorphic edge-read statements that name the
 * record tables a typed edge can end on: the two-endpoint chronology comparison, the
 * backwards-edge scan over the node union, and the connected-record label read. Every
 * function takes a REQUIRED Queryable first (no default, so a caller cannot reach for the
 * process pool by accident) and reads no env. The SQL text, its interpolated identifiers
 * and its parameter order are moved VERBATIM from services/links.ts; the interpolated table,
 * column and expression names arrive as parameters taken from the frozen registries
 * (config/edgeChronologyConfig.ts, the service's title registry), never from caller input.
 * The three-state verdict, the row mapping and the best-effort label catch stay in the service.
 */
import type { QueryResult } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** One endpoint's timestamp source: the table and the column that orders it. */
export interface EdgeNodeSource {
  table: string;
  column: string;
}

/** The `(ts, id) <` verdict of `from` against `to`; no row when either endpoint is unreadable. */
export function readEdgeChronology(
  db: Queryable,
  from: EdgeNodeSource,
  to: EdgeNodeSource,
  fromId: string,
  toId: string,
): Promise<QueryResult> {
  return db.query(
    `SELECT (f.ts, $1::uuid) < (t.ts, $2::uuid) AS backwards
       FROM (SELECT ${from.column} AS ts FROM ${from.table} WHERE id = $1::uuid) f,
            (SELECT ${to.column}   AS ts FROM ${to.table}   WHERE id = $2::uuid) t`,
    [fromId, toId],
  );
}

/** Every chronology-ordered edge whose `from` record is earlier than its `to` record. */
export function readBackwardsEdgeRows(
  db: Queryable,
  nodeSources: readonly EdgeNodeSource[],
  edgeTypes: readonly string[],
): Promise<QueryResult> {
  const nodeUnion = nodeSources
    .map((src) => `SELECT id, ${src.column} AS ts FROM ${src.table}`)
    .join(' UNION ALL ');
  return db.query(
    `WITH node AS (${nodeUnion})
     SELECT l.id, l.edge_type, l.mint_via, l.from_id, l.from_type, l.to_id, l.to_type,
            l.created_at
       FROM links l
       JOIN node f ON f.id = l.from_id
       JOIN node t ON t.id = l.to_id
      WHERE l.edge_type = ANY($1::text[])
        AND (f.ts, f.id) < (t.ts, t.id)
      ORDER BY l.created_at DESC`,
    [edgeTypes],
  );
}

/** The display label of one connected record (`labelExpr` is a registry expression). */
export function readNodeLabel(
  db: Queryable,
  table: string,
  labelExpr: string,
  id: string,
): Promise<QueryResult> {
  return db.query(`SELECT ${labelExpr} AS label FROM ${table} WHERE id = $1`, [id]);
}
