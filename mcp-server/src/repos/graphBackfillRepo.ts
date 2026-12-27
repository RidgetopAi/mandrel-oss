/**
 * graphBackfillRepo — the ONLY SQL home of the graph backfill's core-table statements: the
 * orphan definition (predicate + global count), the all-project orphan enumeration, the
 * repair leg's population fragment with its batch fetch and count, and the source-embedding
 * read the better-neighbour search starts from. Every function takes a REQUIRED Queryable
 * first (no default, so a caller cannot reach for the process pool by accident) and reads no
 * env: the embedding column arrives as a parameter. The SQL text, its interpolated
 * identifiers and its parameter order are moved VERBATIM from services/graphBackfill.ts; the
 * legs, caps, thresholds and writes stay in the service.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { degenerateEmbeddingSql } from '../services/embedding/degenerate.js';
import { EDGE_PROVENANCE } from '../config/graphBackfillConfig.js';

/**
 * THE orphan predicate, as a SQL fragment over an aliased `contexts c`. Every count and every
 * enumeration in this file is built from this one string, so the number the report prints and
 * the set the job processes cannot disagree — the "before/after with their query" acceptance
 * criterion is measuring the same population the work ran over, by construction.
 *
 * It is the same predicate orphanBackfill.findOrphanIds uses: an active context with no row in
 * `links` referencing it on EITHER endpoint.
 */
export const ORPHAN_PREDICATE_SQL =
  `c.archived_at IS NULL
     AND NOT EXISTS (
           SELECT 1 FROM links l WHERE l.from_id = c.id OR l.to_id = c.id
         )`;

/**
 * The full, pasteable global orphan-count query — exported so the report and the proof match.
 *
 * SOFT-DELETE-VIA: ORPHAN_PREDICATE_SQL — the archived_at IS NULL filter is the first line of
 * that shared predicate, which exists precisely so the count, the enumeration and the report
 * cannot describe different populations. This query is FILTERED, not exempt.
 */
export const ORPHAN_COUNT_SQL =
  `SELECT count(*)::int AS orphans FROM contexts c WHERE ${ORPHAN_PREDICATE_SQL}`;

/** Global orphan count across every project. */
export async function countOrphans(db: Queryable): Promise<number> {
  const r = await db.query(ORPHAN_COUNT_SQL);
  return r.rows[0].orphans as number;
}

/** One orphan: its id and project. */
export interface OrphanRow {
  id: string;
  projectId: string | null;
}

/** Enumerate orphans across ALL projects, oldest first, optionally capped (limit <= 0 = no cap). */
export async function findOrphans(db: Queryable, limit: number): Promise<OrphanRow[]> {
  const cap = limit > 0 ? ` LIMIT ${Number(limit)}` : '';
  const r = await db.query(
    `SELECT c.id::text AS id, c.project_id::text AS project_id
       FROM contexts c
      WHERE ${ORPHAN_PREDICATE_SQL}
      ORDER BY c.created_at ASC, c.id ASC${cap}`
  );
  return r.rows.map((row: { id: string; project_id: string | null }) => ({
    id: row.id,
    projectId: row.project_id,
  }));
}

/** One repairable edge plus the measurement of its own target. */
export interface RepairRow {
  id: string;
  fromId: string;
  toId: string;
  projectId: string | null;
  metadata: Record<string, unknown> | null;
  /** Current cosine from → to. null when either side has no usable vector. */
  currentSimilarity: number | null;
}


/**
 * THE REPAIR POPULATION, AS ONE SQL FRAGMENT — the fix for the starvation defect
 * (Reviewer REJECT round 1, T1-1).
 *
 * ── WHAT WENT WRONG ──────────────────────────────────────────────────────────────────
 * The population used to be "every guessed-family edge", and the per-run cap took the first
 * N of it by `created_at`. That works for the GUESSED leg because a rescued orphan stops
 * satisfying the orphan predicate — the population itself shrinks. The repair population did
 * not shrink, so the cap was never a batching window; it was a permanent ceiling on the same
 * frozen N rows. Measured on the prod snapshot, three consecutive capped `--apply` runs:
 *
 *     RUN 1  examined 2000, unchanged 2000, remaining 6739
 *     RUN 2  examined 2000, unchanged 2000, remaining 6739
 *     RUN 3  examined 2000, unchanged 2000, remaining 6739
 *
 * 6,739 of 8,739 repairable edges — 77% — could never be examined by any number of scheduled
 * runs, while the report cheerfully printed "left for next run: 6739" about a next run that
 * could not come. That is the SAME lie `countRepairable` was fixed for one layer up; fixing
 * the count left the starvation that produces it.
 *
 * ── THE FIX ──────────────────────────────────────────────────────────────────────────
 * Make the population "edges that STILL NEED repair", so doing the work removes the row from
 * it exactly as rescuing an orphan does. Successive capped runs then strictly reduce the
 * remaining count to zero, and a converged run examines nothing.
 *
 * ── WHY THIS LIVES IN SQL AND NOT IN TYPESCRIPT ──────────────────────────────────────
 * There used to be an `isHonestlyLabeled()` helper in this file deciding, per row, whether an
 * edge needed re-labelling. Expressing the population in SQL *and* keeping that helper would
 * be two copies of one rule, free to drift — the failure a past incident and C5 name, and the one
 * that makes a filtered-out row and a skipped row disagree. So the helper is DELETED and the
 * rule lives here only; the query returns `needs_relabel` and the loop reads that boolean
 * back, the same way provenanceMeter reads `provenance_class` back from the 079 view rather
 * than re-spelling the classification.
 *
 * ── THE THREE STATES (C1) ────────────────────────────────────────────────────────────
 * `current_similarity` is NULL when either endpoint has no vector or a degenerate (zero-norm)
 * one. An edge we CANNOT MEASURE is not an edge we have judged. Such a row is not silently
 * dropped (it would be re-fetched forever, starving the cap all over again) and not treated
 * as a bad edge either — it is marked `repairUnmeasurable` and leaves the population until
 * the re-embed self-heal worker gives it a usable vector, at which point it re-qualifies.
 */
export const REPAIR_POPULATION_SQL = (col: string): string => `
  FROM links l
  JOIN contexts cf ON cf.id = l.from_id
  JOIN contexts ct ON ct.id = l.to_id
 WHERE l.edge_type = $1
   AND l.created_by = ANY($2)
   -- SOFT-DELETE, HONOURED ON BOTH ENDPOINTS — and it must be, because the OTHER leg of
   -- this same job already does. ORPHAN_PREDICATE_SQL carries \`c.archived_at IS NULL\`, so
   -- without this line one leg of one job respected a user's deletion and the other
   -- re-labeled and re-pointed edges into records the user had deleted.
   --
   -- MEASURED at 67e6f00 on the prod snapshot: 19 archived contexts, and ZERO edges in this
   -- population touching one. That zero is the reason to fix it now rather than a reason not
   -- to: the defect is currently unexercised, so nothing would have surfaced it, and the
   -- archived population only grows. A guard written against today's corpus would pass
   -- whether or not this line exists — which is why the contract test CONSTRUCTS an archived
   -- endpoint instead of looking for one.
   AND cf.archived_at IS NULL
   AND ct.archived_at IS NULL
   AND CASE
         -- UNMEASURABLE: in the population only until we have recorded that we looked.
         WHEN cf.${col} IS NULL OR ct.${col} IS NULL
           OR ${degenerateEmbeddingSql(`cf.${col}`)} OR ${degenerateEmbeddingSql(`ct.${col}`)}
           THEN l.metadata->>'repairUnmeasurable' IS NULL
         -- MEASURABLE: in the population until the edge carries an honest label whose
         -- recorded similarity matches what it actually measures now. The epsilon (not
         -- equality) is deliberate: the value round-trips through jsonb as a double, and an
         -- exactness test would re-qualify the same rows on every run forever.
         ELSE NOT (
                l.metadata->>'provenance' IN ('${EDGE_PROVENANCE.guess}', '${EDGE_PROVENANCE.backfill}')
            AND l.metadata->>'method' IS NOT NULL
            AND l.metadata->>'similarity' IS NOT NULL
            AND abs((l.metadata->>'similarity')::numeric
                    - (1 - (cf.${col} <=> ct.${col}))::numeric) < 1e-6
              )
       END`;;

/**
 * Fetch the next batch of edges that still need repair, together with the CURRENT cosine
 * between their endpoints. Shares {@link REPAIR_POPULATION_SQL} with {@link countRepairable}
 * so the batch and the number reported about it cannot describe different sets.
 */
export async function fetchRepairRows(
  db: Queryable,
  col: string,
  limit: number,
  edgeType: string,
  createdBy: readonly string[]
): Promise<RepairRow[]> {
  const cap = limit > 0 ? ` LIMIT ${Number(limit)}` : '';
  const r = await db.query(
    `SELECT l.id::text            AS id,
            l.from_id::text       AS from_id,
            l.to_id::text         AS to_id,
            l.project_id::text    AS project_id,
            l.metadata            AS metadata,
            CASE
              WHEN cf.${col} IS NULL OR ct.${col} IS NULL THEN NULL
              WHEN ${degenerateEmbeddingSql(`cf.${col}`)} OR ${degenerateEmbeddingSql(`ct.${col}`)} THEN NULL
              ELSE 1 - (cf.${col} <=> ct.${col})
            END AS current_similarity
       ${REPAIR_POPULATION_SQL(col)}
      ORDER BY l.created_at ASC, l.id ASC${cap}`,
    [edgeType, createdBy]
  );
  return r.rows.map((row: Record<string, unknown>) => ({
    id: row.id as string,
    fromId: row.from_id as string,
    toId: row.to_id as string,
    projectId: (row.project_id as string | null) ?? null,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    currentSimilarity:
      row.current_similarity === null || row.current_similarity === undefined
        ? null
        : Number(row.current_similarity),
  }));
}

/**
 * How many edges STILL NEED repair — the denominator behind `remainingUnprocessed`. Built from
 * the SAME fragment the batch is, so a count that says "come back for these" is a claim about
 * rows a next run will genuinely take.
 */
// SOFT-DELETE-VIA: REPAIR_POPULATION_SQL — the archived_at IS NULL predicate on BOTH
// endpoints is carried by that shared fragment, which is deliberately the ONE spelling of
// this population so the count and the batch cannot diverge. This query is FILTERED, not
// exempt; the sweep simply cannot see through the interpolation to say so.
export async function countRepairable(
  db: Queryable,
  col: string,
  edgeType: string,
  createdBy: readonly string[]
): Promise<number> {
  const r = await db.query(
    `SELECT count(*)::int AS n ${REPAIR_POPULATION_SQL(col)}`,
    [edgeType, createdBy]
  );
  return r.rows[0].n as number;
}

/** A context's stored embedding as pgvector text, or null when it has none (or no such row). */
export async function readContextEmbeddingText(
  db: Queryable,
  col: string,
  contextId: string
): Promise<string | null> {
  const src = await db.query(`SELECT ${col}::text AS embedding FROM contexts WHERE id = $1`, [contextId]);
  return src.rows[0]?.embedding ?? null;
}

// ── The per-project orphan backfill's statements (services/orphanBackfill) ─────────────

/** A project resolved from a `--project` ref. */
export interface ProjectRefRow {
  id: string;
  name: string;
}

/** The project whose id, rendered as text, equals `ref` (at most one row). */
export async function findProjectsByIdText(db: Queryable, ref: string): Promise<ProjectRefRow[]> {
  const r = await db.query('SELECT id::text AS id, name FROM projects WHERE id::text = $1', [ref]);
  return r.rows;
}

/** Every project whose name equals `ref` (more than one is an ambiguity the caller reports). */
export async function findProjectsByName(db: Queryable, ref: string): Promise<ProjectRefRow[]> {
  const r = await db.query('SELECT id::text AS id, name FROM projects WHERE name = $1', [ref]);
  return r.rows;
}

/** Active (non-archived) context count in a project — the orphan-rate denominator. */
export async function countActiveContexts(db: Queryable, projectId: string): Promise<number> {
  const r = await db.query(
    `SELECT count(*)::int AS n FROM contexts WHERE project_id = $1 AND archived_at IS NULL`,
    [projectId]
  );
  return r.rows[0].n;
}

/**
 * The orphan set: active contexts in the project with NO edge in `links` on either endpoint.
 * This is the SAME orphan definition used everywhere (NOT EXISTS a links row referencing it).
 * Ordered oldest-first for deterministic processing.
 */
export async function findOrphanIds(db: Queryable, projectId: string): Promise<string[]> {
  const r = await db.query(
    `SELECT c.id::text AS id
       FROM contexts c
      WHERE c.project_id = $1
        AND c.archived_at IS NULL
        AND NOT EXISTS (
              SELECT 1 FROM links l WHERE l.from_id = c.id OR l.to_id = c.id
            )
      ORDER BY c.created_at ASC`,
    [projectId]
  );
  return r.rows.map((row) => row.id);
}
