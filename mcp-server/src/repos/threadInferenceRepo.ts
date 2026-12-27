/**
 * threadInferenceRepo — the ONLY SQL home of thread inference's core-table statements: the
 * one candidate-pool statement (both of its shapes) and the source row's embedding read. The
 * embedding column arrives as a parameter and nothing here reads env; every function that runs
 * a statement takes a REQUIRED Queryable first. The SQL is moved VERBATIM from
 * services/threadInference.ts, which keeps the thresholds, the verdicts and the minting.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { degenerateEmbeddingSql } from '../services/embedding/degenerate.js';

/**
 * Candidate-pool shape knobs. See {@link inferenceCandidateSql}.
 */
export interface CandidateSqlOptions {
  /**
   * Require a candidate to ALREADY have an edge (the live write path's rule, default true).
   *
   * THE RICH-GET-RICHER HOLE (Phase 3). On the WRITE path this clause is
   * correct and deliberate: a fresh capture should attach to something already reachable so
   * inference restores reachability instead of pairing two orphans into an island.
   *
   * On a BACKFILL pass it is fatal. The pool is exactly "contexts that already have an edge",
   * so a project whose contexts are ALL orphans has an empty pool for every one of them and
   * can never self-heal — the state stays stable at 100% orphaned no matter how many times
   * the backfill runs. Measured on the 2026-08-13 prod snapshot: `the-forge` has 1,425
   * contexts and 1,425 orphans, i.e. ZERO reachable candidates, so every orphan there returns
   * `no-candidates` under the write-path rule. That single project is 20% of the whole orphan
   * population.
   *
   * So the backfill passes `false`, and the write path is left EXACTLY as it was — this is a
   * new option with a default that reproduces current behaviour byte-for-byte, not a change
   * to what a live store does.
   */
  requireReachableCandidate?: boolean;
}

/**
 * THE candidate-pool statement, as ONE exported string.
 *
 * Exported so the regression guard EXPLAINs the statement the product actually runs rather
 * than a hand-copied lookalike — a second copy of this SQL in a test could be fenced while
 * the shipped one silently is not, which is the exact shape of defect this guards.
 * Params: $1 source vector, $2 source id, $3 project id, $4 candidate limit.
 *
 * See the long note at the call site for WHY the ORDER BY is fenced from the ivfflat index.
 * BOTH shapes this function can emit are fenced the same way, and the regression guard
 * EXPLAINs both — dropping the reachability filter must not make the statement eligible for
 * the approximate index either.
 *
 * `reachable` is computed in the OUTER select, over the already-limited `best` rows, so it
 * costs one index probe per returned candidate rather than one per row scanned. It is
 * recorded on backfill-minted edges: attaching to an unreachable neighbour is a legitimate
 * outcome of the pass but it builds an island, and that is a fact the edge should carry
 * rather than one a reader has to re-derive.
 */
export function inferenceCandidateSql(column: string, opts: CandidateSqlOptions = {}): string {
  const requireReachable = opts.requireReachableCandidate ?? true;
  const reachabilityFilter = requireReachable
    ? `AND EXISTS (
                     SELECT 1 FROM links l
                      WHERE l.from_id = contexts.id OR l.to_id = contexts.id
                   )`
    : '';
  return `WITH candidates AS MATERIALIZED (
            SELECT id, (${column} <=> $1::vector) AS distance
              FROM contexts
             WHERE id <> $2
               AND project_id = $3
               AND ${column} IS NOT NULL
               AND archived_at IS NULL
               ${reachabilityFilter}
          ),
          best AS (
            SELECT id, distance
              FROM candidates
             -- 'id ASC' makes this LIMIT a TOTAL order: two candidates at the
             -- SAME distance (identical embeddings are not exotic here — a re-stored record,
             -- a duplicated capture) otherwise make WHICH neighbour gets the inferred edge
             -- depend on physical row order, so the same write threads differently on a
             -- replay. It does not touch the fence: the CTE below is MATERIALIZED and carries
             -- no ORDER BY, so the ivfflat index stays structurally out of the path either
             -- way; and it does not touch the NaN-sorts-LAST argument, which is a property of
             -- the FIRST key.
             ORDER BY distance ASC, id ASC
             LIMIT $4
          )
          SELECT b.id,
                 1 - b.distance AS similarity,
                 EXISTS (
                   SELECT 1 FROM links l
                    WHERE l.from_id = b.id OR l.to_id = b.id
                 ) AS reachable
            FROM best b
           ORDER BY b.distance ASC, b.id ASC`;
}


/** The source row as the inference reads it: its embedding as pgvector text, and a zero-norm flag. */
export interface SourceEmbeddingRow {
  embedding: string | null;
  degenerate: boolean | null;
}

/**
 * Read a context's ALREADY-STORED embedding (never re-embed) plus whether it is degenerate.
 * Returns the raw row, or undefined when no such context exists.
 */
export async function readSourceEmbedding(
  db: Queryable,
  column: string,
  contextId: string
): Promise<SourceEmbeddingRow | undefined> {
  const srcRes = await db.query(
    `SELECT ${column}::text AS embedding,
              ${degenerateEmbeddingSql(column)} AS degenerate
         FROM contexts WHERE id = $1`,
    [contextId]
  );
  return srcRes.rows[0];
}
