/**
 * RECALL ORACLE CORPUS, PART 2 — TASK SEARCH + DECISION SEARCH (PLAN-v2 W3.3).
 *
 * The context oracle (recallOracle.corpus.ts) pins contextHandler.searchContext. This corpus does
 * the same for tasksHandler.searchTasks and decisionsHandler.searchDecisions, so a later punch that
 * moves that SQL into repos can seed ONE corpus, run old and new, and prove the ranking unchanged.
 *
 * WHAT THE TWO RANKINGS READ (and what they do not).
 *   tasks:     (cosine, 0 for an un-embedded row) + SEARCH_ID_MATCH_SCORE_BOOST on an id/tag hit,
 *              then created_at DESC, id DESC.            Archived rows excluded unless asked.
 *   decisions: (cosine, 0 for an un-embedded row) + 1 on an id/tag hit, then decision_date and id
 *              in sortDirection (default DESC, 'oldest' = ASC).  Archived excluded unless asked.
 *   Neither reads the clock, so ages only order ties. Rows are still seeded in ONE INSERT per table
 *   with created_at / decision_date = NOW() - <age>: rows of equal age share one timestamp, which is
 *   what makes the exact-tie pair a TRUE tie (same vector AND same timestamp, ordered only by id).
 *
 * VECTORS. conceptEmbedding() over the declared synonym table, so every cosine below is a
 * hand-checkable level. DESIGN RULE (enforced by recallOracle.unit.test.ts): two rows with DIFFERENT
 * vectors never share a cosine for any query, because a mathematical tie between distinct vectors
 * would be ordered by float noise, not by the code under test. Only the declared tie pair shares a
 * vector.   Row concepts (s=secret r=rotate a=audit h=schedule v=retrieval o=storage d=deploy):
 *     R1 s r   R2 s r a   R3 s   R4 s a   R5 s r a h d   R6 a h   R7 o d   R8 v   R9 v d   R10 d
 *   cosine of each against the three text queries (cosine to the query text's own concept vector):
 *     'secret rotate'  (s r)     : R1 1.0000  R2 .8165  R3 .7071  R5 .6325  R4 .5000  others 0
 *     'password lease renewal'   : R1 .9487   R3 .8944  R2 .7746  R4 .6325  R5 .6000  others 0
 *                                  (password, lease -> s;  renewal -> r  => (2,1)/sqrt5)
 *     'storage deploy' (o d)     : R7 1.0000  R10 .7071  R9 .5000  R5 .3162  others 0
 *   An id-prefix or tag query's text is hashed into dimensions no row uses, so EVERY row scores 0
 *   and only the boost and the age order decide it.
 *
 * ADMISSION. An embedded row is always a candidate. The ONE un-embedded row per table (t10, d10) is
 * admitted only by text: its description contains the literal phrase 'secret rotate' (ILIKE), so every
 * 'secret rotate' query admits it; other queries may also admit it by trigram overlap (measured with
 * psql: word_similarity('ref:rot', ...) = .43, 'storage deploy' / 'password lease renewal' about .04-.14).
 * It scores 0 and is the OLDEST row, so it ranks last among the zero-scored rows and below every row
 * with a positive cosine; it can only reach a page whose limit exceeds the number of other rows
 * (the limit-15 queries), and those are all 'secret rotate', where its admission is the literal hit.
 *
 * IDS ARE DERIVED, NEVER WRITTEN (deriveId over the key; no hex literal appears here or in the golden;
 * the pre-merge scrub refuses one). The id-prefix query takes its prefix from a derived id.
 *   Tie pairs: tasks t02/t03 (id DESC => t03 first), decisions d02/d03 (id DESC => d03 first;
 *   under sortDirection 'oldest' the id axis flips too => d02 first). The unit test asserts it.
 *
 * THE GOLDEN (recallOracle.taskDecision.golden.json) is hand-written from this design and never
 * dumped from a handler. Changing it is a reviewed edit.
 */
import { deriveId, idHex } from './recallOracle.corpus.js';

export { deriveId, idHex };

/** Name-based project id for the one seeded project (its own key space; the context oracle uses others). */
export const TD_PROJECT_KEY = 'project:taskdecision';
export const TD_PROJECT_NAME = 'recall-oracle-taskdecision';
export const tdProjectId = (): string => deriveId(TD_PROJECT_KEY);

export interface OracleTaskRow {
  key: string;
  /** Space-separated concept words; null = UN-EMBEDDED (vector NULL). */
  concept: string | null;
  ageDays: number;
  title: string;
  description: string;
  tags: string[];
  archived?: boolean;
}

export interface OracleDecisionRow extends OracleTaskRow {
  decisionType: string;
  rationale: string;
}

/** Query text: literal, or the first `length` hex chars of another row's derived id. */
export type TdQueryText = string | { idPrefixOf: string; length: number };

export interface TdQuery {
  key: string;
  table: 'task' | 'decision';
  query: TdQueryText;
  limit: number;
  offset?: number;
  includeArchived?: boolean;
  sortDirection?: 'newest' | 'oldest';
  decisionType?: string;
  /** What this query proves — read by the unit test and by whoever reviews the golden. */
  kind: string;
  /** includeArchived query: the key of the same query WITHOUT it. */
  archivedTwinOf?: string;
  /** Paging query: the key of the other page of the same query. */
  pageOf?: string;
}

export interface TdCorpus {
  tasks: OracleTaskRow[];
  decisions: OracleDecisionRow[];
  queries: TdQuery[];
  /** Per table: rows identical in vector and age, ordered ONLY by the id tiebreak. */
  tiePairs: { task: [string, string]; decision: [string, string] };
  /** Per table: the un-embedded row, the archived row, the tag-hit row. */
  special: { task: TdSpecial; decision: TdSpecial };
}
export interface TdSpecial { unembedded: string; archived: string; tagged: string }

const PHRASE = 'secret rotate';

const task = (
  key: string, concept: string | null, ageDays: number, title: string, description: string,
  tags: string[] = [], archived = false,
): OracleTaskRow => ({ key, concept, ageDays, title, description, tags, archived });

const decision = (
  key: string, decisionType: string, concept: string | null, ageDays: number, title: string,
  description: string, tags: string[] = [], archived = false,
): OracleDecisionRow => ({
  key, decisionType, concept, ageDays, title, description, tags, archived,
  rationale: `Rationale recorded for ${title.toLowerCase()}`,
});

export const TD_CORPUS: TdCorpus = {
  tasks: [
    task('t01', 'secret rotate', 1, 'Wire the vault hook', 'Hook up the vault client'),
    task('t02', 'secret rotate', 3, 'Draft the vault runbook', 'Runbook for the vault client'),
    task('t03', 'secret rotate', 3, 'Review the vault runbook', 'Second pass over the vault client notes'),
    task('t04', 'secret rotate audit', 10, 'Sweep the vault logs', 'Walk the vault access logs'),
    task('t05', 'secret', 5, 'Tidy the vault folder', 'Clean up the vault folder'),
    task('t06', 'secret audit', 7, 'Check the vault folder', 'Look over the vault folder contents'),
    task('t07', 'audit schedule', 2, 'Book the inspection slot', 'Find a free calendar slot'),
    task('t08', 'storage deploy', 4, 'Ship the table change', 'Roll the table change out'),
    task('t09', 'retrieval', 6, 'Tune the ranking harness', 'Adjust the harness knobs'),
    task('t10', null, 30, 'Old scratch notes', `Scratch about ${PHRASE} cadence, never embedded`),
    task('t11', 'secret rotate', 2, 'Retired vault chore', 'Chore no longer needed', [], true),
    task('t12', 'deploy', 8, 'Plan the rollout window', 'Pick a rollout window', ['ref:rotation-plan']),
    task('t13', 'retrieval deploy', 12, 'Publish the harness', 'Release the harness build'),
    task('t14', 'secret rotate audit schedule deploy', 15, 'Quarterly vault drill', 'Plan the quarterly drill'),
    task('t15', 'retrieval', 9, 'Write the eval notes', 'Notes from the harness eval', ['ref:eval-notes']),
  ],
  decisions: [
    decision('d01', 'security', 'secret rotate', 1, 'Vault client choice', 'Use the vault client'),
    decision('d02', 'security', 'secret rotate', 3, 'Vault runbook format', 'Runbooks live next to code'),
    decision('d03', 'security', 'secret rotate', 3, 'Vault runbook owner', 'Runbooks have a named owner'),
    decision('d04', 'architecture', 'secret rotate audit', 10, 'Vault log retention', 'Keep vault logs a year'),
    decision('d05', 'security', 'secret', 5, 'Vault folder layout', 'One folder per team'),
    decision('d06', 'architecture', 'secret audit', 7, 'Vault folder review', 'Review the folders yearly'),
    decision('d07', 'process', 'audit schedule', 2, 'Inspection slot policy', 'Slots are booked a month out'),
    decision('d08', 'deployment', 'storage deploy', 4, 'Table change policy', 'Table changes ship on Tuesdays'),
    decision('d09', 'tooling', 'retrieval', 6, 'Harness knob policy', 'Knobs are named config'),
    decision('d10', 'security', null, 30, 'Old scratch decision', `Scratch on ${PHRASE} cadence, never embedded`),
    decision('d11', 'security', 'secret rotate', 2, 'Retired vault rule', 'Rule no longer applies', [], true),
    decision('d12', 'deployment', 'deploy', 8, 'Rollout window policy', 'Windows are weekly', ['ref:rotation-plan']),
    decision('d13', 'tooling', 'retrieval deploy', 12, 'Harness release policy', 'Builds are tagged'),
    decision('d14', 'security', 'secret rotate audit schedule deploy', 15, 'Quarterly vault drill rule', 'Drill every quarter'),
    decision('d15', 'tooling', 'retrieval', 9, 'Eval notes policy', 'Eval notes are kept', ['ref:eval-notes']),
  ],
  queries: [
    // ---- tasks ----
    { key: 'tq01', table: 'task', query: PHRASE, limit: 15, kind: 'plain semantic (whole non-archived set; the un-embedded row ranks last)' },
    { key: 'tq02', table: 'task', query: 'password lease renewal', limit: 7, kind: 'paraphrase (synonyms, no shared word with the rows)' },
    { key: 'tq03', table: 'task', query: { idPrefixOf: 't06', length: 12 }, limit: 3, kind: 'id-prefix' },
    { key: 'tq04', table: 'task', query: 'ref:rot', limit: 3, kind: 'partial tag' },
    { key: 'tq05', table: 'task', query: PHRASE, limit: 15, includeArchived: true, archivedTwinOf: 'tq01', kind: 'includeArchived true' },
    { key: 'tq06', table: 'task', query: 'storage deploy', limit: 6, kind: 'plain semantic, second topic' },
    { key: 'tq07', table: 'task', query: '', limit: 5, kind: 'empty query (returns nothing)' },
    // ---- decisions ----
    { key: 'dq01', table: 'decision', query: PHRASE, limit: 15, kind: 'plain semantic (whole non-archived set; the un-embedded row ranks last)' },
    { key: 'dq02', table: 'decision', query: 'password lease renewal', limit: 7, kind: 'paraphrase (synonyms, no shared word with the rows)' },
    { key: 'dq03', table: 'decision', query: { idPrefixOf: 'd06', length: 12 }, limit: 3, kind: 'id-prefix' },
    { key: 'dq04', table: 'decision', query: 'ref:rot', limit: 3, kind: 'partial tag' },
    { key: 'dq05', table: 'decision', query: PHRASE, limit: 15, includeArchived: true, archivedTwinOf: 'dq01', kind: 'includeArchived true' },
    { key: 'dq06', table: 'decision', query: PHRASE, limit: 15, sortDirection: 'oldest', kind: 'sortDirection oldest (date axis AND id axis flip)' },
    { key: 'dq07', table: 'decision', query: PHRASE, limit: 15, decisionType: 'security', kind: 'decisionType filter' },
    { key: 'dq08', table: 'decision', query: PHRASE, limit: 4, offset: 0, kind: 'paging: first page' },
    { key: 'dq09', table: 'decision', query: PHRASE, limit: 4, offset: 4, pageOf: 'dq08', kind: 'paging: limit + offset page' },
  ],
  tiePairs: { task: ['t02', 't03'], decision: ['d02', 'd03'] },
  special: {
    task: { unembedded: 't10', archived: 't11', tagged: 't12' },
    decision: { unembedded: 'd10', archived: 'd11', tagged: 'd12' },
  },
};

/** Row keys of a query's table. */
export const rowKeys = (q: TdQuery, c: TdCorpus = TD_CORPUS): string[] =>
  (q.table === 'task' ? c.tasks : c.decisions).map((r) => r.key);
