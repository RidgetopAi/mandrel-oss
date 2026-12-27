/**
 * contextEmbedHashRepo — the ONLY SQL home of the context embedding-staleness read (W3.3), and the
 * home of the two staleness SQL predicates. Every function takes a REQUIRED Queryable first (no
 * default) and reads no env. Moved verbatim out of services/contextEmbedHash.ts: same SQL text,
 * same parameters.
 *
 * The predicates are DEFINED here and re-exported unchanged by the service, so the repo imports
 * nothing from services/ (no service/repo import cycle).
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/**
 * SQL predicate for the stale set — the same expression as the partial index
 * `idx_contexts_embedding_stale` (migration 122), so the planner can use it. Bare column names:
 * use it in a WHERE over `contexts`.
 */
export const CONTEXT_STALE_SQL_PREDICATE = 'content_hash IS DISTINCT FROM embedded_hash';

/**
 * SQL predicate for the W1.6 self-heal set over the hash pair: STALE (the pair differs) OR UNKNOWN
 * (`embedded_hash IS NULL` — every pre-migration-122 row, which CONTEXT_STALE_SQL_PREDICATE cannot
 * see because NULL/NULL is "not distinct"). A row whose vector is NULL also has a NULL embedded_hash
 * and is selected here too; the engine's column-NULL term selects it independently. Read by
 * services/reembedBackfill.ts (needsReembedSql) — the one place the heal set is defined.
 */
export const CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE =
  `(${CONTEXT_STALE_SQL_PREDICATE} OR embedded_hash IS NULL)`;

/** Is this context's stored embedding stale? `null` when no such row; the decision is made in SQL. */
export async function readContextEmbeddingStale(q: Queryable, contextId: string): Promise<boolean | null> {
  const r = await q.query(
    `SELECT (${CONTEXT_STALE_SQL_PREDICATE}) AS stale FROM contexts WHERE id = $1`,
    [contextId],
  );
  return r.rows.length === 0 ? null : Boolean(r.rows[0].stale);
}
