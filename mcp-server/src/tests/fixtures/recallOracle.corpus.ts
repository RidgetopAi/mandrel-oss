/**
 * RECALL ORACLE CORPUS (PLAN-v2 W3.3 — the A/B oracle that later search-SQL moves must keep equal).
 *
 * WHAT THIS IS: ~40 contexts over two projects and ~20 queries, seeded FRESH on every run
 * with created_at = NOW() - <age>. Relative ages are therefore fixed, and the database clock
 * moves only by the seconds between seed and query. helpers/recallOracle.ts proves those
 * seconds cannot reorder anything (the margin check). A list of ids recorded once would drift
 * with the wall clock (the score decays on NOW(); the recency profile has a 60-day window).
 *
 * WHAT IT IS NOT: a model of semantic quality. Vectors are conceptEmbedding() projections of
 * each row's `concept` words over the declared synonym table, so cosine is a small set of
 * hand-checkable levels (1, 1/sqrt2, ...). It proves the RANKING MECHANISM, not retrieval
 * quality.
 *
 * IDS ARE DERIVED, NEVER WRITTEN. A row's uuid comes from deriveId() over its key, so no hex id
 * literal appears here (the pre-merge scrub refuses one) and the id-prefix query takes its prefix
 * from the derived id. Because the id is a pure function of the key, the exact-tie pair has a
 * fixed `id DESC` order that recallOracle.golden.json records.
 *
 * AGE RULE: no row sits within AGE_EDGE_MARGIN_DAYS of an edge a query reads — the 60-day
 * recency window, or a query's dateFrom. recallOracle.unit.test.ts enforces it.
 *
 * THE GOLDEN (recallOracle.golden.json) is hand-written from this design. It is never dumped from
 * the handler; changing it is a reviewed edit.
 */
import { createHash } from 'node:crypto';

export type OracleProject = 'alpha' | 'beta';
export type OracleSession = 's1' | 's2';

export interface OracleContext {
  key: string;
  project: OracleProject;
  type: string;
  /** relevance_score, 0..10 (importance = relevance / 10). */
  relevance: number;
  tags: string[];
  /** Age in WHOLE days: created_at = NOW() - ageDays days. */
  ageDays: number;
  /** Space-separated concept words; the row's vector is conceptEmbedding(concept). */
  concept: string;
  content: string;
  session?: OracleSession;
}

/** A query's text: literal, or the first `length` hex chars of another row's derived id. */
export type OracleQueryText = string | { idPrefixOf: string; length: number };

export interface OracleQuery {
  key: string;
  project: OracleProject;
  query: OracleQueryText;
  type?: string;
  tags?: string[];
  session?: OracleSession;
  /** dateFrom = (now - N days) ISO, computed when the request is built. */
  dateFromDaysAgo?: number;
  limit?: number;
  offset?: number;
  rankProfile?: 'auto' | 'balanced';
  /** What this query proves — read by the unit test and by whoever reviews the golden. */
  kind: string;
  /** For a paging query: the key of the previous page's query. */
  pageOf?: string;
  /** For the balanced twin of a recency query: the key of the recency query on the same words. */
  balancedTwinOf?: string;
}

export interface OracleCorpus {
  contexts: OracleContext[];
  queries: OracleQuery[];
  /** Rows identical in vector, age, type and relevance — ordered ONLY by the `id DESC` tiebreak. */
  tiePairs: Array<[string, string]>;
}

/** Window edge the recency profile reads (handlers/context.ts: INTERVAL '60 days'). */
export const RECENCY_WINDOW_DAYS = 60;
/** No row may be closer than this to an edge a query reads. */
export const AGE_EDGE_MARGIN_DAYS = 5;
/** Top-K the oracle snapshots per query. */
export const ORACLE_TOP_K = 10;
/** Namespace string mixed into every derived id; bump only with a re-derived golden. */
export const ID_NAMESPACE = 'recall-oracle-corpus-v1';

/** Name-based uuid (version 5 layout) from a key. Pure; no hex literal appears in this file. */
export function deriveId(key: string): string {
  const h = createHash('sha1').update(`${ID_NAMESPACE}|${key}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** Hex id with dashes stripped — what the id-prefix arm compares against. */
export function idHex(key: string): string {
  return deriveId(key).replace(/-/g, '');
}

const c = (
  key: string, project: OracleProject, type: string, relevance: number, ageDays: number,
  concept: string, content: string, tags: string[] = [], session?: OracleSession,
): OracleContext => ({ key, project, type, relevance, tags, ageDays, concept, content, session });

export const RECALL_CORPUS: OracleCorpus = {
  contexts: [
    // ---- alpha (hierarchical memory ON, the default): topic SECRET+ROTATE ----
    c('a01', 'alpha', 'milestone', 9, 2, 'secret rotate', 'Vault lease rollover shipped for the signing keys', [], 's1'),
    c('a02', 'alpha', 'decision', 9, 2, 'secret rotate', 'Decided the lease rollover cadence for signing keys', [], 's1'),
    c('a03', 'alpha', 'note', 5, 3, 'secret rotate', 'Scribbled the lease rollover steps', [], 's2'),
    c('a04', 'alpha', 'planning', 6, 20, 'secret rotate', 'Plan for the lease rollover window', ['ref:rotation-plan'], 's1'),
    c('a05', 'alpha', 'code', 4, 40, 'secret rotate', 'Helper that swaps an expiring lease', [], 's2'),
    c('a06', 'alpha', 'completion', 8, 90, 'secret rotate', 'Finished the lease rollover migration', [], 's1'),
    c('a07', 'alpha', 'note', 3, 120, 'secret rotate', 'Old scratch on lease rollover', [], 's2'),
    c('a08', 'alpha', 'decision', 7, 10, 'secret', 'Keys live in the vault only', [], 's1'),
    c('a09', 'alpha', 'reflections', 6, 45, 'secret audit', 'Looking back at the vault reviews', [], 's2'),
    c('a10', 'alpha', 'note', 3, 6, 'rotate schedule', 'Calendar entry for the quarterly swap', ['bucket:secrets']),
    c('a11', 'alpha', 'milestone', 8, 1, 'secret rotate retrieval', 'Vault swap now searchable', []),
    c('a12', 'alpha', 'code', 7, 15, 'rotate', 'Swap routine for expiring items', []),
    // ---- alpha: topic AUDIT+SCHEDULE ----
    c('a13', 'alpha', 'decision', 8, 5, 'audit schedule', 'Decided the quarterly inspection calendar', []),
    c('a14', 'alpha', 'note', 5, 12, 'audit schedule', 'Inspection calendar draft', ['ref:audit-q3']),
    c('a15', 'alpha', 'completion', 6, 48, 'audit', 'Inspection of the vault finished', [], 's2'),
    c('a16', 'alpha', 'planning', 9, 100, 'audit schedule', 'Old calendar for compliance reviews', []),
    c('a17', 'alpha', 'reflections', 4, 3, 'schedule', 'Thoughts on deadlines', []),
    c('a18', 'alpha', 'milestone', 7, 8, 'audit schedule storage', 'Calendar plus persistence landed', []),
    // ---- alpha: topic STORAGE+DEPLOY ----
    c('a19', 'alpha', 'milestone', 7, 4, 'storage', 'Postgres column added for the new field', []),
    c('a20', 'alpha', 'milestone', 7, 4, 'storage', 'Table column added for the other field', []),
    c('a21', 'alpha', 'decision', 6, 7, 'storage deploy', 'Decided how a schema change ships', []),
    c('a22', 'alpha', 'code', 5, 18, 'storage', 'Persist helper for the schema', ['ref:schema']),
    c('a23', 'alpha', 'note', 2, 2, 'deploy', 'Rollout notes', []),
    c('a24', 'alpha', 'completion', 9, 50, 'storage deploy', 'Database change shipped and persisted', []),
    c('a25', 'alpha', 'planning', 8, 70, 'storage', 'Old persistence plan', [], 's2'),
    // ---- alpha: topic RETRIEVAL ----
    c('a26', 'alpha', 'milestone', 9, 1, 'retrieval', 'Ranking harness online', []),
    c('a27', 'alpha', 'decision', 8, 9, 'retrieval secret', 'Decided how recall treats vault items', []),
    c('a28', 'alpha', 'note', 6, 22, 'retrieval', 'Notes on relevance', ['ref:eval']),
    c('a29', 'alpha', 'code', 4, 42, 'retrieval storage', 'Search over the table', []),
    c('a30', 'alpha', 'reflections', 3, 80, 'retrieval', 'Looking back at recall', [], 's2'),
    c('a31', 'alpha', 'completion', 7, 14, 'retrieval deploy', 'Search rollout finished', []),
    c('a32', 'alpha', 'note', 1, 200, 'retrieval', 'Ancient ranking jotting', []),
    // ---- beta (metadata.hierarchical_memory_enabled = 'false': the BASELINE branch, cosine only) ----
    c('b01', 'beta', 'decision', 5, 5, 'secret rotate', 'Beta: lease rollover decision'),
    c('b02', 'beta', 'note', 5, 1, 'secret rotate', 'Beta: lease rollover note'),
    c('b03', 'beta', 'milestone', 9, 12, 'secret rotate', 'Beta: lease rollover shipped'),
    c('b04', 'beta', 'note', 5, 3, 'secret', 'Beta: vault only'),
    c('b05', 'beta', 'code', 5, 9, 'rotate', 'Beta: swap helper'),
    c('b06', 'beta', 'planning', 5, 2, 'audit', 'Beta: inspection'),
    c('b07', 'beta', 'note', 5, 4, 'secret audit', 'Beta: vault inspection'),
    c('b08', 'beta', 'decision', 5, 20, 'deploy', 'Beta: rollout'),
  ],
  queries: [
    { key: 'q01', project: 'alpha', query: 'secret rotate', kind: 'plain semantic' },
    { key: 'q02', project: 'alpha', query: 'password lease', kind: 'paraphrase (synonyms, no shared word with the rows)' },
    { key: 'q03', project: 'alpha', query: 'recent secret rotate', session: 's2', kind: 'recency word: recency profile + 60-day window' },
    { key: 'q04', project: 'alpha', query: 'recent secret rotate', session: 's2', rankProfile: 'balanced', balancedTwinOf: 'q03', kind: 'rankProfile balanced pins the balanced blend on the recency words' },
    { key: 'q05', project: 'alpha', query: { idPrefixOf: 'a05', length: 12 }, limit: 4, kind: 'id-prefix' },
    { key: 'q06', project: 'beta', query: 'secret rotate', kind: 'baseline project (cosine only)' },
    { key: 'q07', project: 'alpha', query: 'ref:rot', limit: 3, kind: 'partial tag' },
    { key: 'q08', project: 'alpha', query: 'secret rotate', type: 'decision', kind: 'type filter' },
    { key: 'q09', project: 'alpha', query: 'audit schedule', tags: ['ref:audit-q3', 'bucket:secrets'], kind: 'tags filter (overlap)' },
    { key: 'q10', project: 'alpha', query: 'secret rotate', session: 's2', kind: 'sessionId filter' },
    { key: 'q11', project: 'alpha', query: 'secret rotate', dateFromDaysAgo: 30, kind: 'dateFrom' },
    { key: 'q12', project: 'alpha', query: 'secret rotate', limit: 5, offset: 0, kind: 'paging: first page' },
    { key: 'q13', project: 'alpha', query: 'secret rotate', limit: 5, offset: 5, pageOf: 'q12', kind: 'paging: offset page' },
    { key: 'q14', project: 'alpha', query: 'storage', kind: 'exact tie, ordered only by id DESC' },
    { key: 'q15', project: 'alpha', query: 'storage deploy', kind: 'plain semantic, second topic' },
    { key: 'q16', project: 'alpha', query: 'audit schedule', kind: 'plain semantic, third topic' },
    { key: 'q17', project: 'alpha', query: 'latest retrieval ranking', kind: 'recency word, unfiltered' },
    { key: 'q18', project: 'alpha', query: 'retrieval ranking', kind: 'plain semantic, fourth topic' },
    { key: 'q19', project: 'beta', query: 'deploy rollout', limit: 5, kind: 'baseline project, second query' },
    { key: 'q20', project: 'alpha', query: 'secret rotate', type: 'milestone', kind: 'type filter, milestone' },
  ],
  tiePairs: [['a19', 'a20']],
};
