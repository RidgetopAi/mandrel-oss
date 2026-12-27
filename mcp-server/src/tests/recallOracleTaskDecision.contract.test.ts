/**
 * RECALL ORACLE, PART 2 — the DATABASE contract for task search and decision search (PLAN-v2
 * W3.3). Seeds the corpus with ONE INSERT per table, runs every task query through the REAL
 * tasksHandler.searchTasks and every decision query through the REAL decisionsHandler.searchDecisions,
 * and asserts each query's ordered keys equal recallOracle.taskDecision.golden.json — under BOTH
 * embedders, with the two snapshots equal.
 *
 * TEST-ONLY. No product code is touched; this is the oracle a later searchTasks/searchDecisions
 * repo move must keep equal. The golden is hand-written from the corpus design, never dumped.
 *
 * ENV: nothing at module scope. MANDREL_EMBEDDER is set with vi.stubEnv inside each test and
 * restored by vi.unstubAllEnvs in afterAll (vitest.setup.ts fails a file that leaks env). A ranking
 * env (MANDREL_RANK_*, SEARCH_ID_MATCH_SCORE_BOOST, SEARCH_TASK_*) set in the run FAILS the file in
 * beforeAll, naming the variable.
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
import { tasksHandler } from '../handlers/tasks.js';
import { decisionsHandler } from '../handlers/decisions.js';
import { TD_CORPUS } from './fixtures/recallOracle.taskDecision.corpus.js';
import {
  assertRankingEnvPristine, compareRecall, describeDiff, type RecallSnapshot,
} from './helpers/recallOracle.js';
import { seedTaskDecisionCorpus, taskDecisionSnapshot } from './helpers/recallOracleTaskDecision.js';

const EMBEDDERS = ['minilm', 'gemma'] as const;

const goldenFile = JSON.parse(
  readFileSync(new URL('./fixtures/recallOracle.taskDecision.golden.json', import.meta.url), 'utf8'),
) as { queries: Record<string, string[]> };
const golden: RecallSnapshot = {
  queries: Object.fromEntries(
    Object.entries(goldenFile.queries).map(([k, keys]) => [k, { keys, scores: [], nextScore: null }]),
  ),
};

const fns = {
  searchTasks: (req: Parameters<typeof tasksHandler.searchTasks>[0]) => tasksHandler.searchTasks(req),
  searchDecisions: (req: Parameters<typeof decisionsHandler.searchDecisions>[0]) => decisionsHandler.searchDecisions(req),
};
const snapshots: Partial<Record<(typeof EMBEDDERS)[number], RecallSnapshot>> = {};

describe('recall oracle part 2 (task search + decision search ordered-keys golden)', () => {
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
    test(`golden equality under MANDREL_EMBEDDER=${embedder}`, async () => {
      vi.stubEnv('MANDREL_EMBEDDER', embedder);
      const seeded = await seedTaskDecisionCorpus(db, TD_CORPUS);
      try {
        const snap = await taskDecisionSnapshot(fns, TD_CORPUS);
        const diff = compareRecall(golden, snap);
        expect(diff.equal, `snapshot differs from golden:\n${describeDiff(diff)}`).toBe(true);
        snapshots[embedder] = snap;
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
  });
});
