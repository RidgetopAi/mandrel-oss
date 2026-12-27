/**
 * Named exemptions from `infra/db/annSearch.ts` (PLAN-v2 W1.7b).
 *
 * Every tracked non-test source file under src/ whose SQL text holds a pgvector distance
 * operator (cosine, L2 or negative-inner-product) must EITHER import `withAnnSearchTransaction`
 * (it runs an approximate-nearest-neighbour query meant to use the ivfflat index, so its
 * `ivfflat.probes` is set LOCAL to that query's own transaction) OR be named here with the
 * reason it is exact by construction. `annSearchCoverage.contract.test.ts` enforces both
 * halves, and also goes RED on an entry that is stale (file gone, no longer holds an
 * operator, or now imports the helper) or has no reason.
 *
 * WHY A FILE CAN BE EXACT. pgvector's ivfflat index is used ONLY for a statement of the shape
 * `ORDER BY <vector column> <distance operator> <query> [ASC] LIMIT n`. The distance
 * expression must be the bare sort key: wrapping it (`1 - (col <op> q)`, a COALESCE, a
 * weighted blend with recency/importance) or computing it in a pairwise join or a
 * materialized CTE makes the index structurally inapplicable, and the planner scans the
 * filtered rows exactly. `ivfflat.probes` has no effect on such a statement, so it needs no
 * ANN transaction. Do NOT add a file here to silence the test while its query IS an
 * index-eligible ORDER BY: route it through the helper instead.
 *
 * MEASURED (pgvector 0.x on PG16, ivfflat index, enable_seqscan=off and enable_sort=off to push the
 * planner at the index): the bare `ORDER BY col <op> q LIMIT n` plans an Index Scan on the ivfflat
 * index; the `1 - (col <op> q)` and `COALESCE(1 - (col <op> q), 0)` orderings plan Sort + Seq Scan.
 *
 * The reasons below intentionally avoid writing the operators themselves, so this file does
 * not itself match the scan it feeds.
 */
export interface AnnExemption {
  /** Path relative to mcp-server/ (e.g. `src/handlers/context.ts`). */
  readonly file: string;
  /** Why this file's use of a distance operator never reaches the ivfflat index. */
  readonly reason: string;
}

export const ANN_EXEMPTIONS: readonly AnnExemption[] = [
  {
    file: 'src/handlers/context.ts',
    reason:
      'context_search ranks by a derived score: ORDER BY is the COALESCE-wrapped similarity (1 - cosine distance, id-boosted) or a recency/importance/type-weighted blend, never the bare distance column, so the ivfflat index cannot supply the ordering; the gate (id/tag/embedding IS NOT NULL + project/filters) is evaluated on the filtered rows exactly.',
  },
  {
    file: 'src/handlers/decisions.ts',
    reason:
      'decision_search scores rows with a CASE-wrapped 1 - cosine distance expression and orders by that derived search_score (plus tiebreaks), never by the bare distance column, so the ivfflat index is structurally unusable and the scan is exact.',
  },
  {
    file: 'src/repos/decisionSearchRepo.ts',
    reason:
      'decision_search scores rows with a CASE-wrapped 1 - cosine distance expression and orders by that derived search_score (plus tiebreaks), never by the bare distance column, so the ivfflat index is structurally unusable and the scan is exact.',
  },
  {
    file: 'src/repos/taskSearchRepo.ts',
    reason:
      'task search scores rows with a CASE-wrapped 1 - cosine distance expression woven into a derived ORDER BY (with exact-hit/id boosts), never the bare distance column, so the ivfflat index is structurally unusable and the scan is exact.',
  },
  {
    file: 'src/services/belief/candidatePairing.ts',
    reason:
      'DELIBERATELY EXACT: candidate nomination is an existence question, which an approximate index answers wrongly (a probed list may be empty). The distance is computed in a MATERIALIZED CTE with no ORDER BY, fencing the index out; exactCandidateScan.contract.test.ts proves the plan names no vector index even with sorts disabled.',
  },
  {
    file: 'src/repos/beliefPairingRepo.ts',
    reason:
      'DELIBERATELY EXACT: candidate nomination is an existence question, which an approximate index answers wrongly (a probed list may be empty). The distance is computed in a MATERIALIZED CTE with no ORDER BY, fencing the index out; exactCandidateScan.contract.test.ts proves the plan names no vector index even with sorts disabled.',
  },
  {
    file: 'src/repos/threadInferenceRepo.ts',
    reason:
      'DELIBERATELY EXACT: "is there ANY attachable neighbour" is an existence check, which an approximate index answers wrongly. The distance is computed in a MATERIALIZED CTE with no ORDER BY, fencing the index out; exactCandidateScan.contract.test.ts proves it.',
  },
  {
    file: 'src/repos/graphBackfillRepo.ts',
    reason:
      'compares the stored embeddings of two joined rows (a pairwise self-join over links), a per-pair distance rather than a nearest-neighbour search against one query vector, so there is no ORDER BY vector-column sort for the index to serve; the scan is exact.',
  },
  {
    file: 'src/services/embedding/degenerate.ts',
    reason:
      'builds a predicate fragment that takes the negative inner product of a column with ITSELF (a squared-norm test for zero vectors); a per-row filter, not a nearest-neighbour ordering, so it can never use the ivfflat index.',
  },
];
