/**
 * trustReadsRepo — the ONLY SQL home of the trust service's reads against the core tables
 * (W3.3): the downstream-outcome read, the implementing-task read, the supersession-edge read,
 * the declared-supersession recursive closure and the per-record meta reads. Every function
 * takes a REQUIRED Queryable first (no default) and reads no env. Moved verbatim out of
 * services/trust.ts: same SQL text, same interpolated identifiers, same parameter order.
 * The caller passes the same pool value it used for the statement before the move.
 * services/trust.ts holds no core-table SQL; every statement it needs lives here.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { OUTCOME_TARGET_TABLES, type OutcomeTargetTypeName } from '../config/trustConfig.js';

/** Outcome statuses of the records `fromId` points at via `edgeTypes`, for one target type. */
export async function readDownstreamOutcomeStatuses(
  db: Queryable,
  fromId: string,
  edgeTypes: string[],
  toType: OutcomeTargetTypeName
): Promise<Array<{ status: string }>> {
  const { table, statusCol } = OUTCOME_TARGET_TABLES[toType];
  return (
    await db.query(
      `SELECT t.${statusCol} AS status
           FROM links l
           JOIN ${table} t ON t.id = l.to_id
          WHERE l.from_id = $1
            AND l.to_type = $3
            AND l.edge_type = ANY($2)
            AND t.archived_at IS NULL`,
      [fromId, edgeTypes, toType]
    )
  ).rows;
}

/** Statuses of the TASKS that point at decision `toId` via `edgeTypes` (SK3 reverse walk). */
export async function readImplementingTaskStatuses(
  db: Queryable,
  toId: string,
  edgeTypes: string[]
): Promise<Array<{ status: string }>> {
  return (
    await db.query(
      `SELECT t.status AS status
               FROM links l
               JOIN tasks t ON t.id = l.from_id
              WHERE l.to_id = $1
                AND l.from_type = 'task'
                AND l.edge_type = ANY($2)
                AND t.archived_at IS NULL`,
      [toId, edgeTypes]
    )
  ).rows;
}

/** Supersession edges pointing AT `toId`, most recent first. */
export async function readSupersedingEdges(db: Queryable, toId: string): Promise<any[]> {
  return (
    await db.query(
      `SELECT from_id, edge_type, created_by, metadata
         FROM links
        WHERE to_id = $1
          AND edge_type IN ('supersedes', 'possibly_supersedes')
        ORDER BY created_at DESC`,
      [toId]
    )
  ).rows;
}

/** Declared-supersession subgraph reachable from `seed`, to `depthLimit` levels (cycle-safe). */
export async function readDeclaredSupersessionClosure(
  db: Queryable,
  seed: string,
  depthLimit: number
): Promise<Array<{ from_id: string; to_id: string }>> {
  return (
    await db.query(
      `WITH RECURSIVE declared AS (
         SELECT l.from_id,
                l.to_id,
                1 AS depth,
                ARRAY[l.from_id, l.to_id] AS path,
                false AS closes_cycle
           FROM links l
          WHERE l.from_id = $1
            AND l.edge_type = 'supersedes'
            AND l.provenance_class = 'declared'
          UNION ALL
         SELECT l.from_id,
                l.to_id,
                d.depth + 1,
                d.path || l.to_id,
                (l.to_id = ANY(d.path))
           FROM declared d
           JOIN links l ON l.from_id = d.to_id
          WHERE l.edge_type = 'supersedes'
            AND l.provenance_class = 'declared'
            AND d.depth < $2
            AND NOT d.closes_cycle
       )
       SELECT DISTINCT from_id, to_id FROM declared`,
      [seed, depthLimit]
    )
  ).rows;
}

/** A decision's freshness date and own outcome_status (query result, unmapped). */
export async function readDecisionMetaRow(db: Queryable, id: string) {
  return db.query(
    `SELECT decision_date AS created_at, outcome_status
           FROM technical_decisions WHERE id = $1`,
    [id]
  );
}

/** A task's / context's created_at; `table` is a trusted constant chosen by the caller. */
export async function readCreatedAtRow(db: Queryable, table: 'tasks' | 'contexts', id: string) {
  return db.query(`SELECT created_at FROM ${table} WHERE id = $1`, [id]);
}
