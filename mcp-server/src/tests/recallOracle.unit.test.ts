/**
 * RECALL ORACLE — the NO-DATABASE unit tests (PLAN-v2 W3.3). Covers the corpus's query-kind
 * coverage, compareRecall, the margin check, and the env guard. Nothing here touches Postgres.
 *
 * ENV: nothing at module scope; vi.stubEnv inside tests, vi.unstubAllEnvs in afterAll's finally.
 */
import { describe, test, expect, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  AGE_EDGE_MARGIN_DAYS, RECALL_CORPUS, RECENCY_WINDOW_DAYS, deriveId, idHex,
  type OracleContext, type OracleQuery,
} from './fixtures/recallOracle.corpus.js';
import { conceptEmbedding, cosine } from './helpers/embedGeometry.js';
import {
  TD_CORPUS, type OracleDecisionRow, type OracleTaskRow, type TdQuery,
} from './fixtures/recallOracle.taskDecision.corpus.js';
import { buildDecisionRequest, buildTaskRequest } from './helpers/recallOracleTaskDecision.js';
import {
  ORACLE_MAX_CLOCK_DRIFT_SECONDS, ORACLE_MIN_SCORE_GAP, assertMeasurable, assertRankingEnvPristine,
  buildRequest, checkMargin, compareRecall, type RecallSnapshot,
} from './helpers/recallOracle.js';

const golden = JSON.parse(
  readFileSync(new URL('./fixtures/recallOracle.golden.json', import.meta.url), 'utf8'),
) as { queries: Record<string, string[]> };
const ctx = (key: string): OracleContext => {
  const c = RECALL_CORPUS.contexts.find((x) => x.key === key);
  if (!c) throw new Error(`no corpus row ${key}`);
  return c;
};
const query = (key: string): OracleQuery => {
  const q = RECALL_CORPUS.queries.find((x) => x.key === key);
  if (!q) throw new Error(`no corpus query ${key}`);
  return q;
};
const snap = (q: Record<string, string[]>, scores?: Record<string, number[]>): RecallSnapshot => ({
  queries: Object.fromEntries(
    Object.entries(q).map(([k, keys]) => [k, { keys, scores: scores?.[k] ?? keys.map(() => 0), nextScore: null }]),
  ),
});

afterAll(() => {
  try {
    /* no resources */
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('corpus covers each query kind', () => {
  test('every corpus query has a golden entry and vice versa', () => {
    expect(Object.keys(golden.queries).sort()).toEqual(RECALL_CORPUS.queries.map((q) => q.key).sort());
  });

  test('recency-word query: golden excludes a row older than 65 days that the balanced twin returns', () => {
    const rec = query('q03');
    const twin = RECALL_CORPUS.queries.find((q) => q.balancedTwinOf === rec.key)!;
    expect(twin.query).toBe(rec.query);
    expect(twin.rankProfile).toBe('balanced');
    expect(String(rec.query)).toMatch(/\b(recent|latest|current|today|newest)\b/);
    const old = golden.queries[twin.key].filter((k) => ctx(k).ageDays > 65);
    expect(old.length).toBeGreaterThan(0);
    for (const k of old) expect(golden.queries[rec.key]).not.toContain(k);
    // and the recency query keeps something older than 30 days, so a narrower window is visible
    expect(golden.queries[rec.key].some((k) => ctx(k).ageDays > 30)).toBe(true);
  });

  test('id-prefix query: prefix is taken from the derived id and that row ranks first', () => {
    const q = RECALL_CORPUS.queries.find((x) => typeof x.query !== 'string')!;
    const spec = q.query as { idPrefixOf: string; length: number };
    const req = buildRequest(q);
    expect(req.query).toBe(idHex(spec.idPrefixOf).slice(0, spec.length));
    expect(req.query.length).toBeGreaterThanOrEqual(8);
    expect(golden.queries[q.key][0]).toBe(spec.idPrefixOf);
  });

  test('baseline-project query targets the hierarchical-off project', () => {
    const q = query('q06');
    expect(q.project).toBe('beta');
    expect(RECALL_CORPUS.contexts.some((c) => c.project === 'beta')).toBe(true);
    expect(RECALL_CORPUS.contexts.some((c) => c.project === 'alpha')).toBe(true);
  });

  test('offset page does not overlap the previous page', () => {
    const page2 = query('q13');
    const page1 = query(page2.pageOf!);
    expect(page2.offset).toBeGreaterThan(0);
    expect(page2.query).toBe(page1.query);
    const a = golden.queries[page1.key];
    const b = golden.queries[page2.key];
    expect(b.length).toBeGreaterThan(0);
    expect(b.filter((k) => a.includes(k))).toEqual([]);
  });

  test('exact-tie pair: identical but for id, adjacent in the golden in id DESC order', () => {
    expect(RECALL_CORPUS.tiePairs.length).toBeGreaterThan(0);
    for (const [x, y] of RECALL_CORPUS.tiePairs) {
      const a = ctx(x);
      const b = ctx(y);
      expect([a.concept, a.ageDays, a.type, a.relevance, a.project, a.tags.join()])
        .toEqual([b.concept, b.ageDays, b.type, b.relevance, b.project, b.tags.join()]);
      expect(a.content).not.toBe(b.content);
      const [hi, lo] = deriveId(x) > deriveId(y) ? [x, y] : [y, x];
      const tieQuery = RECALL_CORPUS.queries.find((q) => q.kind.startsWith('exact tie'))!;
      const page = golden.queries[tieQuery.key];
      expect(page.indexOf(lo)).toBe(page.indexOf(hi) + 1);
    }
  });

  test('every other kind named in the design is present', () => {
    const kinds = RECALL_CORPUS.queries.map((q) => q.kind).join('|');
    for (const want of ['plain semantic', 'paraphrase', 'partial tag', 'type filter', 'tags filter', 'sessionId', 'dateFrom']) {
      expect(kinds).toContain(want);
    }
    expect(RECALL_CORPUS.queries.some((q) => q.rankProfile === 'balanced')).toBe(true);
  });

  test('no row sits within the edge margin of the recency window or a dateFrom edge', () => {
    const edges = [RECENCY_WINDOW_DAYS, ...RECALL_CORPUS.queries.flatMap((q) => (q.dateFromDaysAgo ? [q.dateFromDaysAgo] : []))];
    for (const c of RECALL_CORPUS.contexts) {
      for (const e of edges) {
        expect(Math.abs(c.ageDays - e), `${c.key} age ${c.ageDays} vs edge ${e}`).toBeGreaterThanOrEqual(AGE_EDGE_MARGIN_DAYS);
      }
    }
  });

  test('size and shape: ~40 rows over two projects, ~20 queries, whole-day ages', () => {
    expect(RECALL_CORPUS.contexts.length).toBeGreaterThanOrEqual(36);
    expect(RECALL_CORPUS.contexts.length).toBeLessThanOrEqual(44);
    expect(RECALL_CORPUS.queries.length).toBeGreaterThanOrEqual(18);
    expect(new Set(RECALL_CORPUS.contexts.map((c) => c.key)).size).toBe(RECALL_CORPUS.contexts.length);
    for (const c of RECALL_CORPUS.contexts) expect(Number.isInteger(c.ageDays)).toBe(true);
    expect(new Set(RECALL_CORPUS.contexts.map((c) => deriveId(c.key))).size).toBe(RECALL_CORPUS.contexts.length);
  });

  test('vectors use declared concepts only on rows (no hashed-token drift)', () => {
    for (const c of RECALL_CORPUS.contexts) {
      const v = conceptEmbedding(c.concept);
      expect(v.slice(7).every((x) => x === 0), c.key).toBe(true);
    }
  });

  test('no id literal in the corpus or golden source', () => {
    const rx = /[0-9a-f]{8}-[0-9a-f]{4}/;
    for (const f of ['./fixtures/recallOracle.corpus.ts', './fixtures/recallOracle.golden.json']) {
      expect(rx.test(readFileSync(new URL(f, import.meta.url), 'utf8')), f).toBe(false);
    }
  });
});

describe('compareRecall', () => {
  const base = snap({ q1: ['a', 'b', 'c'], q2: ['x', 'y'] });

  test('identical snapshots are equal', () => {
    const d = compareRecall(base, snap({ q1: ['a', 'b', 'c'], q2: ['x', 'y'] }));
    expect(d.equal).toBe(true);
    expect(d.queries.q1).toMatchObject({ equal: true, gained: [], lost: [], moved: [] });
  });

  test('a changed set reports gained and lost keys', () => {
    const d = compareRecall(base, snap({ q1: ['a', 'b', 'd'], q2: ['x', 'y'] }));
    expect(d.equal).toBe(false);
    expect(d.queries.q1.gained).toEqual(['d']);
    expect(d.queries.q1.lost).toEqual(['c']);
    expect(d.queries.q1.moved).toEqual([]);
    expect(d.queries.q2.equal).toBe(true);
  });

  test('a pure reorder with the same set reports a move, not a gain or loss', () => {
    const d = compareRecall(base, snap({ q1: ['b', 'a', 'c'], q2: ['x', 'y'] }));
    expect(d.equal).toBe(false);
    expect(d.queries.q1.gained).toEqual([]);
    expect(d.queries.q1.lost).toEqual([]);
    expect(d.queries.q1.moved.map((m) => m.key).sort()).toEqual(['a', 'b']);
    expect(d.queries.q1.moved.find((m) => m.key === 'a')).toEqual({ key: 'a', from: 0, to: 1 });
  });

  test('a query missing on either side is a difference, never equal', () => {
    const dropped = compareRecall(base, snap({ q1: ['a', 'b', 'c'] }));
    expect(dropped.equal).toBe(false);
    expect(dropped.queries.q2).toMatchObject({ equal: false, missing: 'b', lost: ['x', 'y'] });
    const added = compareRecall(snap({ q1: ['a', 'b', 'c'] }), base);
    expect(added.equal).toBe(false);
    expect(added.queries.q2).toMatchObject({ equal: false, missing: 'a', gained: ['x', 'y'] });
    // two empty snapshots with different query names are not equal either
    expect(compareRecall(snap({ q1: [] }), snap({ q9: [] })).equal).toBe(false);
  });
});

describe('margin check', () => {
  test('the constant exceeds twice the steepest 60-second recency drift', () => {
    const steepestPerSecond = 0.9 / (7 * 86_400); // recency profile weight / decay constant, at age 0
    expect(ORACLE_MIN_SCORE_GAP).toBeGreaterThan(2 * steepestPerSecond * ORACLE_MAX_CLOCK_DRIFT_SECONDS);
  });

  test('well-separated scores are measurable; an exact tie is allowed', () => {
    const s = snap({ q1: ['a', 'b', 'c'] }, { q1: [0.9, 0.9, 0.5] });
    expect(checkMargin(s).measurable).toBe(true);
    expect(() => assertMeasurable(s)).not.toThrow();
  });

  test('two adjacent scores closer than the constant mark the snapshot could-not-measure', () => {
    const gap = ORACLE_MIN_SCORE_GAP / 2;
    const s = snap({ q1: ['a', 'b', 'c'] }, { q1: [0.9, 0.9 - gap, 0.2] });
    const r = checkMargin(s);
    expect(r.measurable).toBe(false);
    expect(r.violations).toEqual([{ query: 'q1', rank: 1, gap: expect.closeTo(gap, 12) }]);
    expect(() => assertMeasurable(s)).toThrow(/COULD NOT MEASURE/);
  });

  test('the 10/11 page boundary counts', () => {
    const s: RecallSnapshot = { queries: { q1: { keys: ['a', 'b'], scores: [0.9, 0.5], nextScore: 0.5 - ORACLE_MIN_SCORE_GAP / 2 } } };
    expect(checkMargin(s).violations).toEqual([{ query: 'q1', rank: 2, gap: expect.any(Number) }]);
    expect(() => assertMeasurable(s)).toThrow(/COULD NOT MEASURE/);
  });
});

describe('ranking env guard', () => {
  test('MANDREL_RANK_BAL_SIM set => refuses, naming that variable', () => {
    vi.stubEnv('MANDREL_RANK_BAL_SIM', '0.5');
    try {
      expect(() => assertRankingEnvPristine()).toThrow(/MANDREL_RANK_BAL_SIM/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('SEARCH_ID_MATCH_SCORE_BOOST set => refuses, naming that variable', () => {
    vi.stubEnv('SEARCH_ID_MATCH_SCORE_BOOST', '2');
    try {
      expect(() => assertRankingEnvPristine()).toThrow(/SEARCH_ID_MATCH_SCORE_BOOST/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('SEARCH_TASK_TRGM_ADMIT_FLOOR set => refuses, naming that variable', () => {
    vi.stubEnv('SEARCH_TASK_TRGM_ADMIT_FLOOR', '0.5');
    try {
      expect(() => assertRankingEnvPristine()).toThrow(/SEARCH_TASK_TRGM_ADMIT_FLOOR/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('a pristine env passes', () => {
    expect(() => assertRankingEnvPristine({})).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Part 2: task search + decision search corpus (recallOracle.taskDecision.*)
// ---------------------------------------------------------------------------------------------
const tdGoldenFile = JSON.parse(
  readFileSync(new URL('./fixtures/recallOracle.taskDecision.golden.json', import.meta.url), 'utf8'),
) as { queries: Record<string, string[]> };
const tdGolden = tdGoldenFile.queries;
const tdQueries = (table: 'task' | 'decision'): TdQuery[] => TD_CORPUS.queries.filter((q) => q.table === table);
const tdRows = (table: 'task' | 'decision'): Array<OracleTaskRow | OracleDecisionRow> =>
  (table === 'task' ? TD_CORPUS.tasks : TD_CORPUS.decisions);
const tdRow = (table: 'task' | 'decision', key: string) => {
  const r = tdRows(table).find((x) => x.key === key);
  if (!r) throw new Error(`no ${table} row ${key}`);
  return r;
};
const tdTextOf = (q: TdQuery): string => (q.table === 'task' ? buildTaskRequest(q) : buildDecisionRequest(q)).query ?? '';
/** Modelled cosine of a row against a query (0 for an un-embedded row). */
const tdCosine = (q: TdQuery, key: string): number => {
  const r = tdRow(q.table, key);
  return r.concept === null ? 0 : cosine(conceptEmbedding(tdTextOf(q)), conceptEmbedding(r.concept));
};

describe.each(['task', 'decision'] as const)('task/decision corpus: %s query set', (t) => {
  const qs = tdQueries(t);
  const rows = tdRows(t);
  const special = TD_CORPUS.special[t];

  test('every query has a golden entry and vice versa; every golden key is a row of this table', () => {
    expect(qs.map((q) => q.key).sort()).toEqual(Object.keys(tdGolden).filter((k) => k.startsWith(t === 'task' ? 'tq' : 'dq')).sort());
    for (const q of qs) for (const k of tdGolden[q.key]) expect(rows.map((r) => r.key), `${q.key} ${k}`).toContain(k);
  });

  test('has an id-prefix query, taken from a derived id, whose row ranks first', () => {
    const q = qs.find((x) => typeof x.query !== 'string')!;
    const spec = q.query as { idPrefixOf: string; length: number };
    const text = tdTextOf(q);
    expect(text).toBe(idHex(spec.idPrefixOf).slice(0, spec.length));
    expect(text.length).toBeGreaterThanOrEqual(8);
    expect(q.limit).toBeLessThanOrEqual(4);
    expect(tdGolden[q.key][0]).toBe(spec.idPrefixOf);
    // not already first on age alone, so the boost is what puts it there
    expect(tdRow(t, spec.idPrefixOf).ageDays).toBeGreaterThan(Math.min(...rows.filter((r) => !r.archived).map((r) => r.ageDays)));
  });

  test('has a partial-tag query: its text is a strict substring of a tag, and the tagged row ranks first', () => {
    const q = qs.find((x) => typeof x.query === 'string' && x.kind === 'partial tag')!;
    const tagged = tdRow(t, special.tagged);
    expect(tagged.tags.some((g) => g.toLowerCase().includes(String(q.query).toLowerCase()) && g.length > String(q.query).length)).toBe(true);
    expect(tdGolden[q.key][0]).toBe(special.tagged);
    // another tagged row whose tag does NOT contain the text exists, so the match is selective
    expect(rows.some((r) => r.tags.length > 0 && !r.tags.some((g) => g.includes(String(q.query))))).toBe(true);
  });

  test('has an includeArchived query whose golden holds the archived row its twin omits', () => {
    const q = qs.find((x) => x.includeArchived)!;
    const twin = qs.find((x) => x.key === q.archivedTwinOf)!;
    expect(tdRow(t, special.archived).archived).toBe(true);
    expect(twin.includeArchived).toBeUndefined();
    expect(twin.query).toBe(q.query);
    expect(tdGolden[q.key]).toContain(special.archived);
    expect(tdGolden[twin.key]).not.toContain(special.archived);
    expect(tdGolden[q.key].filter((k) => k !== special.archived)).toEqual(tdGolden[twin.key]);
  });

  test('the exact-tie pair is identical but for id and adjacent in the golden in id DESC order', () => {
    const [x, y] = TD_CORPUS.tiePairs[t];
    const a = tdRow(t, x);
    const b = tdRow(t, y);
    expect([a.concept, a.ageDays, a.tags.join(), a.archived]).toEqual([b.concept, b.ageDays, b.tags.join(), b.archived]);
    expect(a.title).not.toBe(b.title);
    const [hi, lo] = deriveId(x) > deriveId(y) ? [x, y] : [y, x];
    const page = tdGolden[qs.find((q) => q.kind.startsWith('plain semantic'))!.key];
    expect(page.indexOf(lo)).toBe(page.indexOf(hi) + 1);
    // only the pair shares a vector with its age: no third row ties them
    expect(rows.filter((r) => r.concept === a.concept && r.ageDays === a.ageDays && !r.archived).map((r) => r.key).sort()).toEqual([x, y]);
  });

  test('the un-embedded row sits below every row with a positive cosine, in each golden that holds it', () => {
    const u = special.unembedded;
    expect(tdRow(t, u).concept).toBeNull();
    expect(rows.filter((r) => r.concept === null).map((r) => r.key)).toEqual([u]);
    expect(tdRow(t, u).description).toContain('secret rotate');
    const holding = qs.filter((q) => tdGolden[q.key].includes(u));
    expect(holding.length).toBeGreaterThan(0);
    for (const q of holding) {
      const page = tdGolden[q.key];
      const below = page.slice(page.indexOf(u) + 1);
      for (const k of below) expect(tdCosine(q, k), `${q.key}: ${k} below ${u}`).toBe(0);
      // every positive-cosine row of the page (limit permitting) is above it
      for (const k of page.slice(0, page.indexOf(u))) expect(tdRow(t, k).concept).not.toBeNull();
      const inScope = rows.filter((r) => (!r.archived || q.includeArchived)
        && (!q.decisionType || (r as OracleDecisionRow).decisionType === q.decisionType));
      const positives = inScope.map((r) => r.key).filter((k) => tdCosine(q, k) > 0);
      for (const k of positives) expect(page.indexOf(k), `${q.key}: ${k} present`).toBeGreaterThanOrEqual(0);
      for (const k of positives) expect(page.indexOf(k), `${q.key}: ${k} above ${u}`).toBeLessThan(page.indexOf(u));
    }
  });

  test('the empty / paging / limit shape: a golden is never longer than its limit', () => {
    for (const q of qs) expect(tdGolden[q.key].length, q.key).toBeLessThanOrEqual(q.limit);
  });

  test('DESIGN RULE: two rows with different vectors never share a cosine for a text query (no float-noise ties)', () => {
    for (const q of qs.filter((x) => typeof x.query === 'string' && x.query.trim() !== '' && x.kind !== 'partial tag')) {
      const embedded = rows.filter((r) => r.concept !== null);
      for (const a of embedded) {
        for (const b of embedded) {
          if (a.key >= b.key || a.concept === b.concept) continue;
          const [ca, cb] = [tdCosine(q, a.key), tdCosine(q, b.key)];
          if (ca === 0 && cb === 0) continue; // the zero group is ordered by age by design
          expect(Math.abs(ca - cb), `${q.key}: ${a.key} vs ${b.key}`).toBeGreaterThan(1e-3);
        }
      }
    }
  });

  test('the golden is consistent with the modelled score: score is non-increasing down every page', () => {
    for (const q of qs) {
      if (typeof q.query !== 'string' || q.query === '') continue;
      const boosted = q.kind === 'partial tag' ? special.tagged : null;
      const score = (k: string) => (k === boosted ? 1 : 0) + tdCosine(q, k);
      const page = tdGolden[q.key];
      for (let i = 0; i + 1 < page.length; i++) {
        expect(score(page[i]), `${q.key} ${page[i]} before ${page[i + 1]}`).toBeGreaterThanOrEqual(score(page[i + 1]) - 1e-9);
      }
    }
  });

  test('ages are whole days, keys are unique, ids are distinct', () => {
    for (const r of rows) expect(Number.isInteger(r.ageDays)).toBe(true);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    expect(new Set(rows.map((r) => deriveId(r.key))).size).toBe(rows.length);
    for (const r of rows) if (r.concept !== null) expect(conceptEmbedding(r.concept).slice(7).every((v) => v === 0), r.key).toBe(true);
  });
});

describe('task/decision corpus: table-specific kinds', () => {
  test('tasks: an empty query is in the set and its golden is empty', () => {
    const q = tdQueries('task').find((x) => x.query === '')!;
    expect(q).toBeDefined();
    expect(tdGolden[q.key]).toEqual([]);
  });

  test('decisions: sortDirection oldest reverses the tie pair that the default order keeps id DESC', () => {
    const [x, y] = TD_CORPUS.tiePairs.decision;
    const [hi, lo] = deriveId(x) > deriveId(y) ? [x, y] : [y, x];
    const oldest = tdQueries('decision').find((q) => q.sortDirection === 'oldest')!;
    const plain = tdQueries('decision').find((q) => q.kind.startsWith('plain semantic'))!;
    expect(oldest.query).toBe(plain.query);
    const o = tdGolden[oldest.key];
    const p = tdGolden[plain.key];
    expect(p.indexOf(lo)).toBe(p.indexOf(hi) + 1);
    expect(o.indexOf(hi)).toBe(o.indexOf(lo) + 1);
    // the date axis flips too: among zero-scored rows the oldest comes first
    const zeros = (page: string[]) => page.filter((k) => tdCosine(plain, k) === 0).map((k) => tdRow('decision', k).ageDays);
    expect(zeros(o)).toEqual([...zeros(p)].reverse());
  });

  test('decisions: a decisionType filter and a limit+offset page are in the set', () => {
    const type = tdQueries('decision').find((q) => q.decisionType)!;
    for (const k of tdGolden[type.key]) expect((tdRow('decision', k) as OracleDecisionRow).decisionType).toBe(type.decisionType);
    const decisionRows = TD_CORPUS.decisions as OracleDecisionRow[];
    expect(decisionRows.some((r) => r.decisionType !== type.decisionType && !r.archived && tdGolden['dq01'].includes(r.key))).toBe(true);
    const page2 = tdQueries('decision').find((q) => q.pageOf)!;
    const page1 = tdQueries('decision').find((q) => q.key === page2.pageOf)!;
    expect(page2.offset).toBeGreaterThan(0);
    expect(page2.query).toBe(page1.query);
    expect(tdGolden[page2.key].filter((k) => tdGolden[page1.key].includes(k))).toEqual([]);
    expect([...tdGolden[page1.key], ...tdGolden[page2.key]]).toEqual(tdGolden['dq01'].slice(0, page1.limit + page2.limit));
  });

  test('no id literal in the corpus or golden source', () => {
    const rx = /[0-9a-f]{8}-[0-9a-f]{4}/;
    for (const f of ['./fixtures/recallOracle.taskDecision.corpus.ts', './fixtures/recallOracle.taskDecision.golden.json']) {
      expect(rx.test(readFileSync(new URL(f, import.meta.url), 'utf8')), f).toBe(false);
    }
  });

  test('size: each table under 20 rows, new fixture files under 800 lines', () => {
    expect(TD_CORPUS.tasks.length).toBeLessThan(20);
    expect(TD_CORPUS.decisions.length).toBeLessThan(20);
    for (const f of [
      './fixtures/recallOracle.taskDecision.corpus.ts', './helpers/recallOracleTaskDecision.ts',
      './recallOracleTaskDecision.contract.test.ts', './recallOracle.unit.test.ts',
    ]) expect(readFileSync(new URL(f, import.meta.url), 'utf8').split('\n').length, f).toBeLessThan(800);
  });
});
