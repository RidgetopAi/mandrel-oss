/**
 * decisionSearchRepo — the ONLY SQL home of decision_search: the shared filter builder, the page
 * read and the COUNT over the same filter set. Every reader takes a REQUIRED Queryable first (no
 * default, so a caller cannot reach for the process pool by accident) and reads no env. The
 * builder and both statements are moved from handlers/decisions.ts with their bodies unchanged;
 * the embedding of the query, the limit cap, the offset normalisation, row mapping and logging
 * stay in the handler.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';
import { buildSearchMatchPredicate } from '../utils/idResolver.js';
import type { DecisionType, ImpactLevel } from '../types/decision.js';
import type { DecisionStatus, OutcomeStatus, ImplementationStatus, AnswerStatus } from '../config/decisionVocab.js';

export interface SearchDecisionsRequest {
  projectId?: string;
  decisionType?: DecisionType;
  status?: DecisionStatus;
  // outcomeStatus filters the learning-loop RESULT column (outcome_status), which is a
  // DIFFERENT column from `status` (the active/deprecated/… lifecycle). This is the
  // moat-critical read filter: "which decisions FAILED / SUCCEEDED?" — what the GAP1
  // Evaluator needs and what `status` cannot express.
  outcomeStatus?: OutcomeStatus;
  // implementationStatus filters the BUILD column (implementation_status) — a THIRD column,
  // distinct from both `status` (lifecycle) and `outcomeStatus` (result). This is the
  // half-executed-decision read: "which decisions are still only PLANNED?" The field was
  // already returned in every result row but was not queryable, so nothing ever read it in
  // aggregate and nothing corrected it.
  implementationStatus?: ImplementationStatus;
  // THE DECISION INBOX filter: open | discussing | decided —
  // a FOURTH status column, distinct from status/outcomeStatus/implementationStatus.
  // answerStatus:'open' is the inbox read: "every decision waiting on a human."
  answerStatus?: AnswerStatus;
  impactLevel?: ImpactLevel;
  component?: string;
  tags?: string[];
  query?: string;
  dateFrom?: Date;
  dateTo?: Date;
  limit?: number;
  /**
   * REAL PAGINATION: the window START. With `limit` capped at 100 and no
   * offset, a filter class larger than 100 was not enumerable through the public tool at all.
   * Zero/absent = the first page (identical to the pre-change behaviour).
   */
  offset?: number;
  /**
   * Sort direction over decision_date. 'newest' (default, and the only behaviour that existed
   * before) = DESC; 'oldest' = ASC, which is what the staleness question ("planned the
   * longest") actually asks for. On a semantic query this is the tiebreaker AFTER
   * search_score, so relevance ranking is unchanged.
   */
  sortDirection?: 'newest' | 'oldest';
  // A6: surfaced through the route so the filter the model can set actually arrives.
  // The handler ALWAYS selects the outcome columns (SELECT *) and the route maps
  // outcomeStatus/outcomeNotes/lessonsLearned into every result, so this is the
  // display/intent hint the search advertises; accepting it here keeps the
  // declared==forwarded==accepted contract intact (no silently-dropped param).
  includeOutcome?: boolean;
  // SOFT-DELETE: when falsy (default), exclude archived rows
  // (archived_at IS NULL); when true, include archived rows too.
  includeArchived?: boolean;
}

/**
 * SINGLE SOURCE OF TRUTH for the decision-search filter set.
 *
 * Builds the filtered inner SELECT — the WHERE clause + its bound params + the
 * optional semantic score column — WITHOUT the ORDER BY / LIMIT paging. Both
 * searchDecisions() (which appends ranking + the page LIMIT) and countDecisions()
 * (which wraps this in COUNT(*)) call THIS one method, so the WHERE/filter logic
 * exists exactly once (no second, drifting copy). This is why `total`
 * can never diverge from the set the page is drawn from.
 *
 * Returns the base SQL (no ORDER/LIMIT), the params bound to it, the ORDER BY clause
 * to use for the page query, and the next free $n index for the caller's LIMIT param.
 */
export function buildDecisionFilterQuery(
  request: SearchDecisionsRequest,
  projectId: string,
  queryEmbeddingLiteral: string | null
): { baseSql: string; params: any[]; orderBy: string; nextParamIndex: number } {
  const isSemantic = !!(request.query && request.query.trim() && request.query !== '*');

  const params: any[] = [projectId];
  let paramIndex = 2;

  // Build the optional semantic-score SELECT expression.
  //
  // TRIGRAM IS AN ADMISSION PREDICATE, NOT A RANKING SIGNAL.
  // This used to be GREATEST(cosine, word_similarity) — "a row ranks on whichever
  // signal is stronger". MEASURED on the jump probe (Q9): that GREATEST inflated
  // decision scores by up to +0.12 over their true cosine, purely from literal token
  // overlap, which is precisely how 19 of 20 top-2 smart_search slots became decisions.
  // A lexical signal is a RESCUE — it decides whether a row is a CANDIDATE at all —
  // and it is admitted as exactly that by the `word_similarity(...) > 0.1` clause in
  // the WHERE gate below, which is deliberately unchanged. It must never decide how
  // high a row ranks, because it is not on the same scale as a cosine and no other
  // source has it.
  //
  // The score is therefore cosine similarity in [0,1] (0 when the row has no
  // embedding). When the EMBEDDER ITSELF is unavailable there is no cosine to rank on
  // at all, so the whole request degrades to the lexical score — a stated,
  // whole-request fallback rather than a per-row blend.
  let scoreSelect = '';
  let queryParamIdx = -1;
  if (isSemantic) {
    queryParamIdx = paramIndex;
    params.push(request.query!.trim()); // text param for trgm fallback ($2)
    paramIndex++;

    if (queryEmbeddingLiteral !== null) {
      const embParamIdx = paramIndex;
      params.push(queryEmbeddingLiteral); // vector param ($3)
      paramIndex++;
      scoreSelect = `,
      CASE WHEN ${activeEmbeddingColumn()} IS NULL THEN 0
           ELSE 1 - (${activeEmbeddingColumn()} <=> $${embParamIdx}::vector) END AS search_score`;
    } else {
      // Embedder unavailable → text-only score.
      scoreSelect = `,
      word_similarity($${queryParamIdx},
        coalesce(title,'') || ' ' || coalesce(description,'') || ' ' ||
        coalesce(rationale,'') || ' ' || coalesce(problem_statement,'')) AS search_score`;
    }
  }

  // ID-PREFIX + PARTIAL-TAG MATCH.
  // The Command UI Decisions box (and the MCP tool) sends typed text as `query`. A
  // bare id (full UUID or hex prefix) or a partial tag (`ref:`) used to match NOTHING
  // here — search only looked at prose, and tag matching was the EXACT `tags && [..]`
  // (request.tags) path, never the free-text query. buildSearchMatchPredicate
  // (centralized in utils/idResolver — REUSES the resolver's normalizeShortId + the
  // SAME parameterized `id::text LIKE prefix||'%'` contract; NO second id-resolver)
  // returns the ADDITIVE OR-predicate, or null for an empty / `*` query so the
  // non-query path is byte-for-byte unchanged (no regression). Built at the LIVE
  // paramIndex so its $n placeholders + appended params line up exactly. The same
  // fragment is woven into the score (exact id/tag -> rank #1) AND the signal gate
  // (admit a bare-id query that has zero prose overlap). SECURITY: every value is a
  // BOUND parameter — nothing is concatenated into SQL.
  const idTagMatch = isSemantic
    ? buildSearchMatchPredicate(request.query, paramIndex, { idColumn: 'id', tagsColumn: 'tags' })
    : null;
  if (idTagMatch) {
    params.push(...idTagMatch.params);
    paramIndex = idTagMatch.nextParamIndex;
    // Boost an exact id/tag hit ABOVE any semantic/text score (both live in [0,1]) so a
    // bare-id query surfaces the EXACT decision as result #1, without disturbing the
    // ranking of ordinary text queries. Folded INTO the existing search_score column so
    // the OUTPUT SHAPE (search_score -> similarity) stays unchanged.
    if (scoreSelect) {
      scoreSelect = scoreSelect.replace(
        / AS search_score$/,
        ` + (CASE WHEN ${idTagMatch.sql} THEN 1 ELSE 0 END) AS search_score`,
      );
    } else {
      scoreSelect = `, (CASE WHEN ${idTagMatch.sql} THEN 1 ELSE 0 END) AS search_score`;
    }
  }

  let sql = `
      SELECT *${scoreSelect} FROM technical_decisions
      WHERE project_id = $1
    `;

  // SOFT-DELETE: exclude archived decisions by DEFAULT (archived_at
  // IS NULL); includeArchived:true returns them too. Constant predicate, no param.
  if (!request.includeArchived) {
    sql += ` AND archived_at IS NULL`;
  }

  // Add filters
  if (request.decisionType) {
    sql += ` AND decision_type = $${paramIndex}`;
    params.push(request.decisionType);
    paramIndex++;
  }

  if (request.status) {
    sql += ` AND status = $${paramIndex}`;
    params.push(request.status);
    paramIndex++;
  }

  // outcome_status is a SEPARATE column from `status` (lifecycle). This filters the
  // learning-loop result so the GAP1 Evaluator can read back "all the failed/
  // successful decisions" via the tool alone.
  if (request.outcomeStatus) {
    sql += ` AND outcome_status = $${paramIndex}`;
    params.push(request.outcomeStatus);
    paramIndex++;
  }

  // implementation_status is a THIRD column, separate from BOTH `status` (lifecycle) and
  // `outcome_status` (result). This is the filter that makes the half-executed-decision
  // class enumerable — "every decision still only planned". It lives in the
  // SHARED builder, so countDecisions() filters on it identically and `total` can never
  // disagree with the page.
  if (request.implementationStatus) {
    sql += ` AND implementation_status = $${paramIndex}`;
    params.push(request.implementationStatus);
    paramIndex++;
  }

  // THE DECISION INBOX filter — a FOURTH status column,
  // distinct from status/outcomeStatus/implementationStatus. answerStatus:'open' is the
  // inbox read a person needs: "every decision waiting on a human." Same shared builder, so
  // countDecisions() and the REST /api/decisions?answerStatus=open page can never disagree.
  if (request.answerStatus) {
    sql += ` AND answer_status = $${paramIndex}`;
    params.push(request.answerStatus);
    paramIndex++;
  }

  if (request.impactLevel) {
    sql += ` AND impact_level = $${paramIndex}`;
    params.push(request.impactLevel);
    paramIndex++;
  }

  if (request.component) {
    sql += ` AND $${paramIndex} = ANY(affected_components)`;
    params.push(request.component);
    paramIndex++;
  }

  if (request.tags && request.tags.length > 0) {
    sql += ` AND tags && $${paramIndex}`;
    params.push(request.tags);
    paramIndex++;
  }

  if (isSemantic) {
    // Keep ONLY rows with a real signal: an embedding (semantic candidate) OR a
    // text/trigram overlap. Mirrors the old ILIKE gate but additionally admits
    // semantic-only matches that share no literal substring.
    //
    // ID/TAG ADMIT: OR in the id-prefix + partial-tag match so a
    // bare-id or partial-tag query — which need NOT share any prose overlap, and may
    // hit an un-embedded legacy row — is admitted by the gate. The match fragment was
    // already bound above (idTagMatch.params pushed), so we only reference its $n here;
    // no new params for it on this line.
    const idTagAdmit = idTagMatch ? `\n          OR ${idTagMatch.sql}` : '';
    sql += ` AND (
        ${activeEmbeddingColumn()} IS NOT NULL OR
        title ILIKE $${paramIndex} OR
        description ILIKE $${paramIndex} OR
        rationale ILIKE $${paramIndex} OR
        problem_statement ILIKE $${paramIndex} OR
        word_similarity($${queryParamIdx},
          coalesce(title,'') || ' ' || coalesce(description,'') || ' ' ||
          coalesce(rationale,'') || ' ' || coalesce(problem_statement,'')) > 0.1${idTagAdmit}
      )`;
    params.push(`%${request.query!.trim()}%`);
    paramIndex++;
  }

  if (request.dateFrom) {
    sql += ` AND decision_date >= $${paramIndex}`;
    params.push(request.dateFrom);
    paramIndex++;
  }

  if (request.dateTo) {
    sql += ` AND decision_date <= $${paramIndex}`;
    params.push(request.dateTo);
    paramIndex++;
  }

  // Rank by semantic relevance when querying; else by decision_date. `sortDirection` flips ONLY the date axis: on a semantic query it is the TIEBREAKER after
  // search_score, so relevance ranking is untouched. Default 'newest' = DESC,
  // byte-identical to the pre-change clause for every existing caller.
  //
  // STABLE ORDER UNDER PAGINATION: `id` is appended as the final tiebreaker. Without it,
  // rows sharing a decision_date (bulk-recorded decisions routinely do) have an UNDEFINED
  // relative order in Postgres, so two different OFFSET windows over the same filter set
  // could return the same row twice and skip another — the page-boundary bug that makes
  // "fully enumerable" quietly false. The COUNT wrapper ignores ORDER BY, so this costs
  // nothing there.
  const dateDir = request.sortDirection === 'oldest' ? 'ASC' : 'DESC';
  const orderBy = isSemantic
    ? ` ORDER BY search_score DESC, decision_date ${dateDir}, id ${dateDir}`
    : ` ORDER BY decision_date ${dateDir}, id ${dateDir}`;

  return { baseSql: sql, params, orderBy, nextParamIndex: paramIndex };
}

/**
 * The page read: the builder's filtered SELECT, its ranking, `LIMIT`, and `OFFSET` only when a
 * positive offset was asked for (so the emitted SQL for an offset-less caller is unchanged).
 * `limit` arrives already capped and `offset` already normalised. Returns the rows as read.
 */
export async function searchDecisionRows(
  q: Queryable,
  request: SearchDecisionsRequest,
  projectId: string,
  queryEmbeddingLiteral: string | null,
  limit: number,
  offset: number
): Promise<any[]> {
  const { baseSql, params, orderBy, nextParamIndex } =
    buildDecisionFilterQuery(request, projectId, queryEmbeddingLiteral);

  let sql = `${baseSql}${orderBy} LIMIT $${nextParamIndex}`;
  params.push(limit);

  // Appended only when a positive offset was asked for. Paired with the id tiebreaker in
  // `orderBy` — an OFFSET over a non-total order is what silently duplicates and skips rows
  // across page boundaries.
  if (offset > 0) {
    sql += ` OFFSET $${nextParamIndex + 1}`;
    params.push(offset);
  }

  const result = await q.query(sql, params);
  return result.rows;
}

/**
 * COUNT of ALL decisions matching the SAME filter set as the page read, with no page LIMIT.
 * Passes a null embedding literal on purpose: COUNT needs only the WHERE clause, so it binds
 * no embedding parameter. Zero rows count as 0.
 */
export async function countDecisionRows(
  q: Queryable,
  request: SearchDecisionsRequest,
  projectId: string
): Promise<number> {
  // SOFT-DELETE-VIA: baseSql — buildDecisionFilterQuery appends `AND archived_at IS NULL`
  // unless includeArchived was asked for, and this count deliberately reuses that exact
  // builder so it can never drift from the page's filter set. FILTERED, not exempt.
  const { baseSql, params } = buildDecisionFilterQuery(request, projectId, null);
  const sql = `SELECT COUNT(*)::int AS count FROM (${baseSql}) AS filtered`;
  const result = await q.query(sql, params);
  return result.rows[0]?.count ?? 0;
}
