/**
 * beliefPairingRepo — the ONLY SQL home of the belief pairing reads (the record clock, the
 * source row and the stage-1 neighbour statement) and the cost ledger's per-project rollup.
 * Every function takes a REQUIRED Queryable first (no default, so a caller cannot reach for
 * the process pool by accident) and reads no env. The SQL text, its interpolated identifiers
 * and its parameter order are moved VERBATIM from services/belief/candidatePairing.ts and
 * services/belief/costLedger.ts. The interpolated table, column and embedding-column names
 * arrive as parameters taken from the service's frozen EMBEDDED_TABLES registry and the
 * embedding config (resolved by the caller, because this module reads no env), never from
 * caller input. The three-state results, failure classification and logging stay in the
 * services.
 */
import type { QueryResult } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** One embedded record table, as the service's EMBEDDED_TABLES registry describes it. */
export interface EmbeddedTableSpec {
  table: string;
  type: string;
  contentCol: string;
  /** Per-table creation-timestamp column (contexts: created_at; decisions: decision_date). */
  createdCol: string;
}

/** One record's clock, read from the per-table creation column. */
export function readRecordCreatedAtRow(
  db: Queryable,
  spec: Pick<EmbeddedTableSpec, 'table' | 'createdCol'>,
  id: string,
): Promise<QueryResult> {
  return db.query(
    `SELECT ${spec.createdCol} AS created_at FROM ${spec.table} WHERE id = $1`,
    [id],
  );
}

/** The source record's embedding + auto-record kind + content, in one round-trip. */
export function readPairingSourceRow(
  db: Queryable,
  spec: Pick<EmbeddedTableSpec, 'table' | 'contentCol'>,
  embeddingColumn: string,
  id: string,
): Promise<QueryResult> {
  return db.query(
    `SELECT ${embeddingColumn}::text AS embedding, metadata->>'kind' AS kind, ${spec.contentCol} AS content
         FROM ${spec.table} WHERE id = $1`,
    [id],
  );
}

/**
 * THE STAGE-1 NEIGHBOUR STATEMENT, as ONE exported string — DELIBERATELY FENCED FROM THE
 * APPROXIMATE VECTOR INDEX (`AS MATERIALIZED` is a documented optimization barrier, PG12+):
 * nomination is an EXISTENCE question and an ivfflat scan cannot answer one. The full
 * rationale is kept with the service that calls it (services/belief/candidatePairing.ts);
 * the plan guard (exactCandidateScan.contract.test.ts) EXPLAINs this exported string.
 *
 * `, id ASC` makes the LIMIT a TOTAL order. DISTANCE FIRST, TEXT LAST: `scored` carries only
 * (id, distance); `eligible` applies the legacy content-prefix exclusion; `ranked` applies
 * the LIMIT strictly AFTER every filter that removes candidates.
 *
 * Params: $1 source vector, $2 project id, $3 source id, $4 source type, $5 pairMinCosine,
 * $6 pairMaxCosine, $7 excluded auto-record kinds, $8 excluded content-prefix ILIKE patterns,
 * $9 pairTopK.
 */
export function beliefCandidateSql(spec: EmbeddedTableSpec, column: string): string {
  // Same-project (privacy) + has-embedding + not-self, cosine within [min,max]. project
  // scoping: match the source's project; when the source project is null we only pair with
  // other null-project rows (defensive — normally set). Auto-record neighbours
  // (metadata->>'kind' in the exclude list) are filtered out (`<> ALL($7)`); an empty list is a
  // no-op (every kind is `<> ALL({})`). Legacy untagged auto-records are ALSO filtered by
  // content prefix (`NOT ... ILIKE ANY($8)`); an empty pattern array makes `ILIKE ANY`
  // vacuously false → NOT(false) = no-op. A NaN distance (a zero-norm/degenerate vector on
  // either side) fails both band comparisons and is excluded here, exactly as before.
  return `WITH scored AS MATERIALIZED (
            SELECT id, distance
              FROM (
                SELECT id, (${column} <=> $1::vector) AS distance
                  FROM ${spec.table}
                 WHERE ${column} IS NOT NULL
                   AND ($2::uuid IS NULL AND project_id IS NULL OR project_id = $2::uuid)
                   AND NOT (id = $3::uuid AND $4 = '${spec.type}')
                   AND coalesce(metadata->>'kind', '') <> ALL($7::text[])
              ) d
             WHERE 1 - distance >= $5
               AND 1 - distance <= $6
          ),
          eligible AS (
            SELECT s.id, s.distance
              FROM scored s
              JOIN ${spec.table} t ON t.id = s.id
             WHERE NOT (coalesce(t.${spec.contentCol}, '') ILIKE ANY($8::text[]))
          ),
          ranked AS (
            SELECT id, distance
              FROM eligible
             ORDER BY distance ASC, id ASC
             LIMIT $9
          )
          SELECT r.id::text AS id,
                 t.${spec.contentCol} AS content,
                 t.${spec.createdCol} AS created_at,
                 1 - r.distance AS cosine
            FROM ranked r
            JOIN ${spec.table} t ON t.id = r.id
           ORDER BY r.distance ASC, r.id ASC`;
}

/** Run the stage-1 neighbour statement for one table. */
export function readCandidateNeighbours(
  db: Queryable,
  spec: EmbeddedTableSpec,
  column: string,
  params: readonly unknown[],
): Promise<QueryResult> {
  return db.query(beliefCandidateSql(spec, column), params as any[]);
}

/** The cost ledger's per-project rollup over the window (`sinceExpr` is a fixed literal expression). */
export function readCostRollupByProject(
  db: Queryable,
  sinceExpr: string,
  days: number,
): Promise<QueryResult> {
  return db.query(
    `SELECT c.project_id::text AS project_id, p.name AS project_name,
            count(*)::bigint AS calls, coalesce(sum(c.cost_usd),0)::numeric AS cost_usd
       FROM belief_adjudication_costs c
       LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.created_at >= ${sinceExpr}
      GROUP BY c.project_id, p.name
      ORDER BY cost_usd DESC`,
    [days],
  );
}
