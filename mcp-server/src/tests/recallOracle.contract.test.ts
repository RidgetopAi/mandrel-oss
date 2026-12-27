/**
 * RECALL ORACLE — the DATABASE contract (PLAN-v2 W3.3). Seeds the corpus in ONE INSERT, runs
 * every corpus query through the REAL contextHandler.searchContext, and asserts each query's
 * ordered top-N fixture keys equal recallOracle.golden.json — under BOTH embedders, with the
 * two snapshots equal, and again after re-seeding every age shifted by one minute.
 *
 * WHY THE SHIFT IS IN THE SEED: fake timers do not move the database clock. Re-seeding with
 * every created_at a minute older is the only way to exercise "the clock moved" against NOW().
 *
 * No product code is touched; this is the oracle a later search-SQL move must keep equal. The
 * golden is hand-written from the corpus design (see the fixture), never dumped from the handler.
 *
 * ENV: nothing at module scope. MANDREL_EMBEDDER is set with vi.stubEnv inside each test and
 * restored by vi.unstubAllEnvs in afterAll (vitest.setup.ts fails a file that leaks env).
 */
import { vi, describe, test, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async ({ text }: { text: string }) => {
      const g = await import('./helpers/embedGeometry.js');
      return { embedding: g.conceptEmbedding(text), dimensions: g.embedDim(), model: 'recall-oracle-concept' };
    }),
  },
}));

import { db } from '../config/database.js';
import { contextHandler } from '../handlers/context.js';
import { RECALL_CORPUS } from './fixtures/recallOracle.corpus.js';
import {
  assertMeasurable, assertRankingEnvPristine, compareRecall, describeDiff, recallSnapshot, seedCorpus,
  type RecallSnapshot,
} from './helpers/recallOracle.js';

const EMBEDDERS = ['minilm', 'gemma'] as const;
/** One minute older, applied to every row at seed time. */
const SHIFT_SECONDS = 60;
/** Cross-embedder score agreement (same cosines at two geometries; float4 noise only). */
const SCORE_TOLERANCE = 1e-6;

const goldenFile = JSON.parse(
  readFileSync(new URL('./fixtures/recallOracle.golden.json', import.meta.url), 'utf8'),
) as { queries: Record<string, string[]> };
const golden: RecallSnapshot = {
  queries: Object.fromEntries(
    Object.entries(goldenFile.queries).map(([k, keys]) => [k, { keys, scores: [], nextScore: null }]),
  ),
};

const search = (req: Parameters<typeof contextHandler.searchContext>[0]) => contextHandler.searchContext(req);
const snapshots: Partial<Record<(typeof EMBEDDERS)[number], RecallSnapshot>> = {};

describe('recall oracle (context search ids@10 golden)', () => {
  beforeAll(() => {
    // Fails the whole file, naming the variable, when the ranking is retuned in this run.
    assertRankingEnvPristine();
  });

  afterAll(async () => {
    try {
      await db.end();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  for (const embedder of EMBEDDERS) {
    test(`golden equality + one-minute shift under MANDREL_EMBEDDER=${embedder}`, async () => {
      vi.stubEnv('MANDREL_EMBEDDER', embedder);

      let seeded = await seedCorpus(db, RECALL_CORPUS);
      try {
        const snap = await recallSnapshot(search, RECALL_CORPUS);
        assertMeasurable(snap); // could-not-measure FAILS here, it never skips
        const diff = compareRecall(golden, snap);
        expect(diff.equal, `snapshot differs from golden:\n${describeDiff(diff)}`).toBe(true);
        snapshots[embedder] = snap;
      } finally {
        await seeded.cleanup();
      }

      // Same corpus, every age one minute older: the snapshot must not move.
      seeded = await seedCorpus(db, RECALL_CORPUS, { ageShiftSeconds: SHIFT_SECONDS });
      try {
        const shifted = await recallSnapshot(search, RECALL_CORPUS);
        assertMeasurable(shifted);
        const diff = compareRecall(snapshots[embedder]!, shifted);
        expect(diff.equal, `a one-minute age shift moved the ranking:\n${describeDiff(diff)}`).toBe(true);
      } finally {
        await seeded.cleanup();
      }
    });
  }

  test('the minilm and gemma snapshots are equal', () => {
    const a = snapshots.minilm;
    const b = snapshots.gemma;
    expect(a && b, 'both embedder runs must have produced a snapshot').toBeTruthy();
    const diff = compareRecall(a!, b!);
    expect(diff.equal, `minilm vs gemma:\n${describeDiff(diff)}`).toBe(true);
    for (const [k, qa] of Object.entries(a!.queries)) {
      qa.scores.forEach((s, i) => {
        expect(Math.abs(s - b!.queries[k].scores[i]), `${k} score ${i}`).toBeLessThan(SCORE_TOLERANCE);
      });
    }
  });
});
