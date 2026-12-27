/**
 * taskSearchRepo — SQL home of task search (TasksHandler.searchTasks). The statement builder
 * and the read live here; the handler keeps the empty-query short circuit, the embedding call
 * and its fallback, the limit cap, pool checkout and the row mapping. The reader takes a
 * REQUIRED Queryable first (no default, so a unit of work cannot reach for the process pool by
 * accident). The SQL text is moved verbatim from the handler.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';
import { buildSearchMatchPredicate } from '../utils/idResolver.js';
import { SEARCH_ID_MATCH_SCORE_BOOST } from '../config/searchConfig.js';
import { TASK_SEARCH_TRGM_ADMIT_FLOOR } from '../config/taskConfig.js';

/**
 * A task's searchable document, in SQL: title + description + every metadata.noteLog note.
 * The SAME function backs the lexical columns, so the semantic adapter's text gate and the
 * lexical channel agree on what text a task "contains".
 */
export const TASK_SEARCH_DOCUMENT_SQL = 'mandrel_task_search_text(title, description, metadata)';

export interface TaskSearchInput {
  projectId: string;
  query: string;
  /** The query's vector literal; null on the embedder-down path (text matching only). */
  queryEmbeddingLiteral: string | null;
  includeArchived?: boolean;
  /** Already capped by the caller. */
  limit: number;
}

export function buildTaskSearchQuery(input: TaskSearchInput): { sql: string; params: any[] } {
  const { query, queryEmbeddingLiteral } = input;
  const params: any[] = [input.projectId, query];
  // $1 = projectId, $2 = the raw query text (trgm). Both are always bound, so the
  // lexical gate works identically on the embedded and the degraded path.
  let paramIndex = 3;

  // COSINE, floored at 0 for an un-embedded row. `<=>` against NULL yields NULL, and a
  // NULL search_score sorts NULLS FIRST under `ORDER BY ... DESC` — an un-embedded row
  // would take rank #1 carrying a 0% displayed score. Same null-safety the context
  // ranker applies.
  let scoreSelect: string;
  if (queryEmbeddingLiteral !== null) {
    const embParamIdx = paramIndex++;
    params.push(queryEmbeddingLiteral);
    scoreSelect = `CASE WHEN ${activeEmbeddingColumn()} IS NULL THEN 0
                                ELSE 1 - (${activeEmbeddingColumn()} <=> $${embParamIdx}::vector) END`;
  } else {
    scoreSelect = `word_similarity($2, ${TASK_SEARCH_DOCUMENT_SQL})`;
  }

  // ID-PREFIX + PARTIAL-TAG MATCH via the SHARED predicate builder — the same one decisions
  // use, so a bare id or a partial `ref:`/`task:` tag resolves identically whichever source
  // answers. It is woven into BOTH the ORDER BY (exact hit → rank #1) and the admission gate
  // (a bare-id query shares no prose overlap and may hit an un-embedded row).
  //
  // ⚠️ THE BOOST IS REPORTED SEPARATELY, NOT FOLDED INTO THE SCORE — a deliberate divergence
  // from how decisions do it. There the boost is ADDED into the one `search_score` column and
  // smart_search's decision adapter recovers the cosine by inference (`cosine = min(1, raw)`,
  // `boost = max(0, raw - 1)`). That inversion is only correct while the boost is EXACTLY 1,
  // and SEARCH_ID_MATCH_SCORE_BOOST is env-overridable: at 0.5 a boosted 0.4-cosine row yields
  // raw 0.9, which the inversion reads as an unboosted cosine of 0.9. So this source emits the
  // two facts as two columns and nothing downstream has to guess.
  const idTagMatch = buildSearchMatchPredicate(query, paramIndex, {
    idColumn: 'id',
    tagsColumn: 'tags',
  });
  let idTagHitSelect = 'false';
  if (idTagMatch) {
    params.push(...idTagMatch.params);
    paramIndex = idTagMatch.nextParamIndex;
    idTagHitSelect = `(${idTagMatch.sql})`;
  }

  const archivedFilter = input.includeArchived ? '' : ' AND archived_at IS NULL';
  const idTagAdmit = idTagMatch ? `\n              OR ${idTagMatch.sql}` : '';
  const ilikeIdx = paramIndex++;
  params.push(`%${query}%`);

  // ADMISSION GATE. Keep only rows with a real signal: an embedding (semantic
  // candidate), a literal substring hit, a trigram overlap above the configured floor,
  // or an id/tag hit. A row with none of those is noise, not a low-ranked result.
  //
  // TOTAL ORDER. The rank key is the cosine PLUS the boost (so an exact id/tag hit is
  // #1), then created_at, then `id` — the final tiebreaker, because rows sharing a score
  // AND a timestamp have an UNDEFINED relative order in Postgres, which makes every ranking
  // guard over this source flaky.
  const sql = `
            SELECT *,
                   ${scoreSelect} AS search_score,
                   ${idTagHitSelect} AS id_tag_hit
              FROM tasks
             WHERE project_id = $1${archivedFilter}
               AND (
                 ${activeEmbeddingColumn()} IS NOT NULL
              OR ${TASK_SEARCH_DOCUMENT_SQL} ILIKE $${ilikeIdx}
              OR word_similarity($2, ${TASK_SEARCH_DOCUMENT_SQL})
                   > ${TASK_SEARCH_TRGM_ADMIT_FLOOR}${idTagAdmit}
               )
             ORDER BY (${scoreSelect}
                       + CASE WHEN ${idTagHitSelect} THEN ${SEARCH_ID_MATCH_SCORE_BOOST} ELSE 0 END) DESC,
                      created_at DESC, id DESC
             LIMIT $${paramIndex}`;
  params.push(input.limit);
  return { sql, params };
}

export async function selectTaskSearchRows(q: Queryable, input: TaskSearchInput): Promise<any[]> {
  const { sql, params } = buildTaskSearchQuery(input);
  const result = await q.query(sql, params);
  return result.rows;
}
