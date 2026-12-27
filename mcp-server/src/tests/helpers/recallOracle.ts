/**
 * RECALL ORACLE HELPERS (PLAN-v2 W3.3 — "the oracle is needed the moment search SQL moves
 * into a repo"). The corpus and the golden live in tests/fixtures/recallOracle.*; this file is
 * the machinery: seed the corpus, snapshot what a search function returns for it, diff two
 * snapshots, and refuse to call a corpus measurable when the clock could reorder it.
 *
 * THE A/B SHAPE. `search` is ANY function with contextHandler.searchContext's signature. A
 * later punch seeds ONE corpus once and runs the frozen old SQL and the new repo against it in
 * the same run, then compareRecall(old, new) must report equal. Nothing here imports the
 * handler's value, only its types, so that punch can hand in whichever implementation it likes.
 *
 * WHY THE CLOCK IS A PROBLEM AND HOW IT IS BOUNDED. The score reads NOW() (the decay term, and
 * the 60-day window of the recency profile), so a list of ids recorded today would drift with no
 * code change. The corpus is therefore seeded fresh with created_at = NOW() - <age>, in ONE
 * INSERT so equal ages share one timestamp; relative ages are then fixed and the clock moves only
 * by the seconds between seed and query. checkMargin proves those seconds cannot reorder
 * anything: adjacent scores that differ must differ by more than ORACLE_MIN_SCORE_GAP.
 */
import type { SearchContextRequest, SearchResult } from '../../handlers/context.js';
import { activeEmbeddingColumn, conceptEmbedding, embedDim } from './embedGeometry.js';
import {
  ORACLE_TOP_K, deriveId, idHex,
  type OracleCorpus, type OracleProject, type OracleQuery, type OracleSession,
} from '../fixtures/recallOracle.corpus.js';

/** Any function with searchContext's signature — the seam the A/B diff plugs into. */
export type RecallSearch = (request: SearchContextRequest) => Promise<SearchResult[]>;

/** The slice of a pg pool the seeder needs. */
export interface OracleDb {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

// ---------------------------------------------------------------------------------------------
// Margin constants — named, with the arithmetic that justifies them.
// ---------------------------------------------------------------------------------------------

/**
 * The longest a run may take between seed and query for the margin proof to hold. A snapshot is
 * 20 queries against a seeded table; 60 s is generous by two orders of magnitude.
 */
export const ORACLE_MAX_CLOCK_DRIFT_SECONDS = 60;

/**
 * Two adjacent scores that differ by no more than this are NOT proven stable against clock drift.
 *
 * DERIVATION. The only term that moves with the clock is recency. Its slope is steepest at age 0
 * in the recency profile: weight 0.90, 7-day decay constant => 0.90 / (7 * 86400) = 1.49e-6 per
 * second, i.e. 8.9e-5 over ORACLE_MAX_CLOCK_DRIFT_SECONDS. Two rows can drift in opposite
 * directions only relative to each other, so the worst swap needs a gap under 2 * 8.9e-5 = 1.8e-4.
 * 1e-3 is ~5.6x that (the balanced profile's slope is ~80x smaller still). recallOracle.unit.test.ts
 * re-derives this bound and asserts the constant exceeds it.
 */
export const ORACLE_MIN_SCORE_GAP = 1e-3;

/** Scores closer than this are an EXACT tie (identical expressions), ordered by the tiebreak. */
export const ORACLE_TIE_EPSILON = 1e-9;

// ---------------------------------------------------------------------------------------------
// Env guard
// ---------------------------------------------------------------------------------------------

/**
 * Env names that retune the ranking. Weights are read at module load, so a set one changes the golden.
 * SEARCH_TASK_* is the task-search family (admission floor, default page size) the task/decision
 * oracle (recallOracle.taskDecision.contract.test.ts) also measures.
 */
const RANKING_ENV = /^MANDREL_RANK_|^SEARCH_ID_MATCH_SCORE_BOOST$|^SEARCH_TASK_/;

/**
 * Refuse to measure under a retuned ranking. The weights are module constants
 * (config/rankingConfig.ts) and the golden is written for the defaults; a run with any
 * MANDREL_RANK_* or SEARCH_ID_MATCH_SCORE_BOOST set would be measuring the env, not the code.
 * Throws naming every variable found.
 */
export function assertRankingEnvPristine(env: NodeJS.ProcessEnv = process.env): void {
  const set = Object.keys(env).filter((k) => RANKING_ENV.test(k) && env[k] !== undefined && env[k] !== '');
  if (set.length === 0) return;
  throw new Error(
    `RECALL ORACLE REFUSES TO RUN: ${set.sort().join(', ')} ${set.length === 1 ? 'is' : 'are'} set. ` +
    `Ranking weights are module constants and recallOracle.golden.json is written for the shipped ` +
    `defaults, so a retuned run would measure the environment, not the code. Unset ${set.length === 1 ? 'it' : 'them'} and re-run.`,
  );
}

// ---------------------------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------------------------

export interface SeedOptions {
  /** Extra age added to EVERY row, in seconds (the one-minute-shift run). Default 0. */
  ageShiftSeconds?: number;
}

export interface SeededCorpus {
  projectIds: Record<OracleProject, string>;
  sessionIds: Record<OracleSession, string>;
  cleanup: () => Promise<void>;
}

const PROJECTS: OracleProject[] = ['alpha', 'beta'];
const SESSIONS: OracleSession[] = ['s1', 's2'];
const projectIdOf = (p: OracleProject) => deriveId(`project:${p}`);
const sessionIdOf = (s: OracleSession) => deriveId(`session:${s}`);

async function wipe(q: OracleDb, corpus: OracleCorpus): Promise<void> {
  const contextIds = corpus.contexts.map((c) => deriveId(c.key));
  await q.query('DELETE FROM contexts WHERE id = ANY($1::uuid[]) OR project_id = ANY($2::uuid[])', [contextIds, PROJECTS.map(projectIdOf)]);
  await q.query('DELETE FROM sessions WHERE id = ANY($1::uuid[])', [SESSIONS.map(sessionIdOf)]);
  await q.query('DELETE FROM projects WHERE id = ANY($1::uuid[]) OR name = ANY($2::text[])', [
    PROJECTS.map(projectIdOf), PROJECTS.map((p) => `recall-oracle-${p}`),
  ]);
}

/**
 * Seed the corpus: two projects (beta carries hierarchical_memory_enabled = 'false', the
 * baseline branch), two sessions, and EVERY context in ONE multi-row INSERT so rows with equal
 * ages share one created_at. Vectors are written to the ACTIVE embedder's column at its geometry.
 * Leftovers from an earlier run are wiped first (ids are derived, so they are findable).
 */
export async function seedCorpus(q: OracleDb, corpus: OracleCorpus, opts: SeedOptions = {}): Promise<SeededCorpus> {
  await wipe(q, corpus);
  for (const p of PROJECTS) {
    const metadata = p === 'beta' ? { hierarchical_memory_enabled: 'false' } : {};
    await q.query(
      `INSERT INTO projects (id, name, description, metadata) VALUES ($1, $2, 'recall oracle corpus', $3::jsonb)`,
      [projectIdOf(p), `recall-oracle-${p}`, JSON.stringify(metadata)],
    );
  }
  for (const s of SESSIONS) {
    await q.query(
      `INSERT INTO sessions (id, project_id, agent_type, display_id) VALUES ($1, $2, 'test', $3)`,
      [sessionIdOf(s), projectIdOf('alpha'), `recall-oracle-${s}`],
    );
  }

  const rows = corpus.contexts.map((c) => ({
    id: deriveId(c.key),
    project_id: projectIdOf(c.project),
    session_id: c.session ? sessionIdOf(c.session) : null,
    context_type: c.type,
    content: c.content,
    vec: `[${conceptEmbedding(c.concept).join(',')}]`,
    relevance: c.relevance,
    tags: c.tags,
    age_days: c.ageDays,
  }));
  if (rows[0] && conceptEmbedding(corpus.contexts[0].concept).length !== embedDim()) {
    throw new Error('recallOracle: vector geometry does not match the active embedder');
  }
  await q.query(
    `INSERT INTO contexts (id, project_id, session_id, context_type, content, ${activeEmbeddingColumn()}, relevance_score, tags, created_at)
     SELECT x.id, x.project_id, x.session_id, x.context_type, x.content, x.vec::vector, x.relevance, x.tags,
            NOW() - (x.age_days * INTERVAL '1 day') - ($2::double precision * INTERVAL '1 second')
       FROM jsonb_to_recordset($1::jsonb)
         AS x(id uuid, project_id uuid, session_id uuid, context_type text, content text,
              vec text, relevance double precision, tags text[], age_days int)`,
    [JSON.stringify(rows), opts.ageShiftSeconds ?? 0],
  );

  return {
    projectIds: { alpha: projectIdOf('alpha'), beta: projectIdOf('beta') },
    sessionIds: { s1: sessionIdOf('s1'), s2: sessionIdOf('s2') },
    cleanup: () => wipe(q, corpus),
  };
}

// ---------------------------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------------------------

export interface QuerySnapshot {
  /** Ordered fixture keys of the page (at most the query's limit; default ORACLE_TOP_K). */
  keys: string[];
  /** The sort key of each returned row (combined_score, or raw similarity on the baseline branch). */
  scores: number[];
  /** Score of the row just past the page, or null — needed to prove the page boundary is stable. */
  nextScore: number | null;
}
export interface RecallSnapshot { queries: Record<string, QuerySnapshot> }

/** The effective page size of a query. */
export function pageLimit(q: OracleQuery): number {
  return q.limit ?? ORACLE_TOP_K;
}

/** Resolve a corpus query into the real request. `nowMs` anchors dateFrom. Asks for one extra row (margin). */
export function buildRequest(q: OracleQuery, nowMs: number = Date.now()): SearchContextRequest {
  const text = typeof q.query === 'string' ? q.query : idHex(q.query.idPrefixOf).slice(0, q.query.length);
  const req: SearchContextRequest = {
    query: text,
    projectId: projectIdOf(q.project),
    limit: pageLimit(q) + 1,
  };
  if (q.type) req.type = q.type;
  if (q.tags) req.tags = q.tags;
  if (q.session) req.sessionId = sessionIdOf(q.session);
  if (q.dateFromDaysAgo !== undefined) req.dateFrom = new Date(nowMs - q.dateFromDaysAgo * 86_400_000).toISOString();
  if (q.offset) req.offset = q.offset;
  if (q.rankProfile) req.rankProfile = q.rankProfile;
  return req;
}

/** The sort key a returned row ranked on. */
function sortKey(r: SearchResult): number {
  if (typeof r.combined_score === 'number') return r.combined_score;
  return (r.relevance ?? 0) / 100;
}

/**
 * Run every corpus query through `search` and record the ordered fixture keys + scores. A
 * returned id that is not a corpus row is an error: the queries are project-scoped, so a stranger
 * means the seed was polluted and the snapshot would be meaningless.
 */
export async function recallSnapshot(search: RecallSearch, corpus: OracleCorpus, nowMs: number = Date.now()): Promise<RecallSnapshot> {
  const keyOf = new Map(corpus.contexts.map((c) => [deriveId(c.key), c.key] as const));
  const queries: Record<string, QuerySnapshot> = {};
  for (const q of corpus.queries) {
    const rows = await search(buildRequest(q, nowMs));
    const limit = pageLimit(q);
    const keys = rows.slice(0, limit).map((r) => {
      const k = keyOf.get(r.id);
      if (!k) throw new Error(`recallSnapshot: query ${q.key} returned a row that is not in the corpus (${r.id})`);
      return k;
    });
    queries[q.key] = {
      keys,
      scores: rows.slice(0, limit).map(sortKey),
      nextScore: rows.length > limit ? sortKey(rows[limit]) : null,
    };
  }
  return { queries };
}

// ---------------------------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------------------------

export interface QueryDiff {
  equal: boolean;
  /** Keys in b not in a. */
  gained: string[];
  /** Keys in a not in b. */
  lost: string[];
  /** Keys in both whose relative order changed, with their 0-based position on each side. */
  moved: Array<{ key: string; from: number; to: number }>;
  /** Set when the query exists on one side only — always a difference, never equal. */
  missing?: 'a' | 'b';
}
export interface RecallDiff { equal: boolean; queries: Record<string, QueryDiff> }

/** Compare two snapshots by ordered keys. A query missing on either side is a difference. */
export function compareRecall(a: RecallSnapshot, b: RecallSnapshot): RecallDiff {
  const out: Record<string, QueryDiff> = {};
  for (const key of new Set([...Object.keys(a.queries), ...Object.keys(b.queries)])) {
    const qa = a.queries[key];
    const qb = b.queries[key];
    if (!qa || !qb) {
      const present = qa ?? qb;
      out[key] = {
        equal: false,
        gained: qa ? [] : [...present.keys],
        lost: qb ? [] : [...present.keys],
        moved: [],
        missing: qa ? 'b' : 'a',
      };
      continue;
    }
    const inB = new Set(qb.keys);
    const inA = new Set(qa.keys);
    const gained = qb.keys.filter((k) => !inA.has(k));
    const lost = qa.keys.filter((k) => !inB.has(k));
    const commonA = qa.keys.filter((k) => inB.has(k));
    const commonB = qb.keys.filter((k) => inA.has(k));
    const moved = commonA
      .map((k, i) => (commonB[i] === k ? null : { key: k, from: qa.keys.indexOf(k), to: qb.keys.indexOf(k) }))
      .filter((m): m is { key: string; from: number; to: number } => m !== null);
    const identical = qa.keys.length === qb.keys.length && qa.keys.every((k, i) => k === qb.keys[i]);
    out[key] = { equal: identical, gained, lost, moved };
  }
  return { equal: Object.values(out).every((d) => d.equal), queries: out };
}

/** Human-readable difference list for an assertion message. Empty string when equal. */
export function describeDiff(d: RecallDiff): string {
  return Object.entries(d.queries)
    .filter(([, q]) => !q.equal)
    .map(([k, q]) =>
      q.missing
        ? `${k}: missing on side ${q.missing}`
        : `${k}: gained [${q.gained}] lost [${q.lost}] moved [${q.moved.map((m) => `${m.key} ${m.from}->${m.to}`)}]`)
    .join('\n');
}

// ---------------------------------------------------------------------------------------------
// Margin check
// ---------------------------------------------------------------------------------------------

export interface MarginViolation { query: string; rank: number; gap: number }
export interface MarginReport {
  /** false = COULD NOT MEASURE. Never a pass. */
  measurable: boolean;
  violations: MarginViolation[];
}

/**
 * Inside each page and across the page/next boundary, adjacent scores that DIFFER must differ by
 * more than `minGap`. Equal scores (within ORACLE_TIE_EPSILON) are an exact tie, which the
 * `created_at DESC, id DESC` tiebreak orders deterministically and the clock cannot reorder
 * (both rows move together).
 */
export function checkMargin(snap: RecallSnapshot, minGap: number = ORACLE_MIN_SCORE_GAP): MarginReport {
  const violations: MarginViolation[] = [];
  for (const [query, qs] of Object.entries(snap.queries)) {
    const seq = qs.nextScore === null ? qs.scores : [...qs.scores, qs.nextScore];
    for (let i = 0; i + 1 < seq.length; i++) {
      const gap = Math.abs(seq[i] - seq[i + 1]);
      if (gap > ORACLE_TIE_EPSILON && gap <= minGap) violations.push({ query, rank: i + 1, gap });
    }
  }
  return { measurable: violations.length === 0, violations };
}

/** Throws when the snapshot is could-not-measure, so a contract test FAILS rather than skips. */
export function assertMeasurable(snap: RecallSnapshot, minGap: number = ORACLE_MIN_SCORE_GAP): void {
  const r = checkMargin(snap, minGap);
  if (r.measurable) return;
  throw new Error(
    `RECALL ORACLE COULD NOT MEASURE: ${r.violations.length} adjacent score pair(s) closer than ${minGap} ` +
    `(a minute of clock drift could swap them): ` +
    r.violations.map((v) => `${v.query}@rank${v.rank} gap=${v.gap.toExponential(2)}`).join(', ') +
    `. Redesign the corpus rows; this is not a pass.`,
  );
}
