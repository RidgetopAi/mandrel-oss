/**
 * CONTROL CHARACTERS IN EMBED TEXT + PER-ROW RE-EMBED BACKOFF — unit contract.
 *
 * THE DEFECT (measured on prod 2026-11-21): 8 contexts held ANSI escapes (U+001B, terminal
 * output pasted into content). `validateInput` threw "Input text contains control characters"
 * before the model was called, so they never embedded — and the self-heal sweep retried all 8
 * every 15 minutes, forever (32 ERROR lines/hour).
 *
 * WHAT THIS FILE PROVES, through the shipped entry points (EmbeddingService.generateEmbedding
 * and ReembedWorker.runOnce → reembedBackfill → ReembedBackoff). Only the model backend and
 * the pg pool are fakes:
 *   1. a context containing control characters EMBEDS, and the text the backend receives has
 *      the ANSI sequences removed while \t and \n survive;
 *   2. a worker sweep heals a prod-shaped ESC row, writing ONLY the embedding column;
 *   3. a row that always fails is retried on sweeps 1, 2, 4, 8, 16 — not every sweep — with its
 *      reason surfaced, and an edit to its text makes it eligible at once;
 *   4. control: with the cap at 0 the same row is retried every sweep (the old behaviour).
 * Pins gemma like degenerateEmbeddingChokePoint.unit.test.ts (prod's embedder), and restores.
 */
import { vi, describe, test, expect, afterAll, beforeEach } from 'vitest';

const PRIOR_EMBEDDER = vi.hoisted(() => {
  const previous = process.env.MANDREL_EMBEDDER;
  process.env.MANDREL_EMBEDDER = 'gemma';
  return previous;
});

/** Every text the mocked model backend was handed, in order. */
const backend = vi.hoisted(() => ({ received: [] as string[], outage: false }));

vi.mock('../services/embedding/ollamaModel.js', async () => {
  const { activeEmbedder } = await import('../config/embeddingConfig.js');
  return {
    generateOllamaEmbedding: vi.fn(async (text: string) => {
      backend.received.push(text);
      if (backend.outage) {
        // What generateOllamaEmbedding throws when the daemon is down (fetch rejects).
        const { EmbeddingError, EmbeddingErrorType } = await import('../services/embedding/types.js');
        const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' });
        throw new EmbeddingError(`Ollama request failed: ${cause.message}`, EmbeddingErrorType.NETWORK_ERROR, true, cause);
      }
      // A POISON row gets a zero vector: the choke point rejects it as degenerate on every
      // attempt (a backend THROW would fall through to the test runner's mock embedder).
      const v = new Array(activeEmbedder().dimensions).fill(0);
      if (!text.includes('POISON')) v[0] = 1;
      return { embedding: v, dimensions: v.length, model: 'mocked-backend' };
    }),
    isOllamaAvailable: vi.fn(async () => true),
  };
});

import { EmbeddingService } from '../services/embedding/EmbeddingService.js';
import { sanitizeForEmbedding, EMBEDDER_REJECTED_CONTROL_CHARS } from '../services/embedding/sanitize.js';
import { ReembedWorker } from '../services/reembedWorker.js';
import { ReembedBackoff } from '../services/reembedBackoff.js';
import { backfillTable, backfillSpec } from '../services/reembedBackfill.js';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';
import { RESILIENCE_CONFIG } from '../config/resilienceConfig.js';

afterAll(() => {
  if (PRIOR_EMBEDDER === undefined) delete process.env.MANDREL_EMBEDDER;
  else process.env.MANDREL_EMBEDDER = PRIOR_EMBEDDER;
});

/** Shape of the prod rows: colourised terminal output inside a completion context. */
const ANSI_CONTENT = 'Gate result:\n\x1B[32mPASS\x1B[0m\tsuite-a\n\x1B[1;31mFAIL\x1B[0m\tsuite-b\x1B]0;osc-payload\x07 done';

/** In-memory stand-in for the pg pool: one contexts table, the other registered tables empty. */
function fakePool(rows: Array<{ id: string; content: string }>) {
  const col = activeEmbeddingColumn();
  const state = rows.map((r) => ({ ...r, project_id: 'p', context_type: 'completion', tags: [], embedded: false }));
  const updates: string[] = [];
  const pool = {
    query: vi.fn(async (sql: string, params: any[] = []) => {
      if (sql.startsWith('SELECT count(*)')) return { rows: [{ n: state.filter((r) => !r.embedded).length }] };
      if (sql.startsWith('SELECT') && sql.includes('FROM contexts')) return { rows: state.filter((r) => !r.embedded) };
      if (sql.startsWith('SELECT')) return { rows: [] };
      if (sql.startsWith('UPDATE')) {
        updates.push(sql);
        // Embedding column + the staleness pair (migration 122) — and nothing else:
        // never `content`, `tags`, or any other column.
        // W1.6: BOTH hashes are stamped, guarded on the inputs the text was built from.
        expect(sql.replace(/\s+/g, ' ').trim()).toBe(
          `UPDATE contexts SET ${col} = $1::vector, embedded_hash = $3, content_hash = $3 WHERE id = $2 AND content IS NOT DISTINCT FROM $4 AND context_type IS NOT DISTINCT FROM $5 AND tags IS NOT DISTINCT FROM $6::text[]`
        );
        const row = state.find((r) => r.id === params[1]);
        if (row) row.embedded = true;
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    }),
  };
  return { pool: pool as any, state, updates };
}

const attemptsFor = (marker: string) => backend.received.filter((t) => t.includes(marker)).length;

beforeEach(() => {
  backend.received.length = 0;
  backend.outage = false;
  ReembedWorker.backoff.reset();
});

describe('text containing control characters embeds', () => {
  test('generateEmbedding succeeds; the backend gets sanitized text with \\t and \\n kept', async () => {
    const svc = new EmbeddingService();
    const result = await svc.generateEmbedding({ text: ANSI_CONTENT, role: 'document' });
    expect(result.embedding.length).toBeGreaterThan(0);

    expect(backend.received).toHaveLength(1);
    const seen = backend.received[0];
    expect(EMBEDDER_REJECTED_CONTROL_CHARS.test(seen)).toBe(false);
    expect(seen).toContain('PASS\tsuite-a\nFAIL\tsuite-b');
    expect(seen).not.toMatch(/\[[0-9;]*m/); // no orphaned "[32m" after the ESC is gone
    expect(seen).not.toContain('osc-payload'); // OSC payload removed with its sequence
  });

  test('sanitizer: stray C0/DEL become spaces, allowed whitespace and clean text untouched', () => {
    expect(sanitizeForEmbedding('a\x00b\x08c\x7Fd\x1Be')).toBe('a b c d e');
    const clean = 'plain text\twith\ttabs\r\nand newlines';
    expect(sanitizeForEmbedding(clean)).toBe(clean);
    expect(sanitizeForEmbedding('')).toBe('');
    // CSI needs a final byte in [@-~] after [0-9;?]* — a bare ESC[ before a space is not one.
    expect(sanitizeForEmbedding('a\x1B[ b')).toBe('a [ b');
    // Known, accepted limit: ESC[H is a valid CSI (cursor home), so the H goes with it.
    expect(sanitizeForEmbedding('\x1B[Hello')).toBe('ello');
  });

  test('a worker sweep heals a prod-shaped ESC context and writes only the embedding column + staleness hashes', async () => {
    const { pool, state, updates } = fakePool([{ id: 'ansi-row', content: ANSI_CONTENT }]);
    const r = await ReembedWorker.runOnce(pool);
    expect(r.tables!.contexts).toMatchObject({ total: 1, done: 1, failed: 0, deferred: 0 });
    expect(updates).toHaveLength(1);
    expect(state[0].embedded).toBe(true);
    expect(state[0].content).toBe(ANSI_CONTENT); // stored content not mutated
  });
});

describe('a permanently failing row is not retried at full rate', () => {
  test('default cap: 20 sweeps → attempts on sweeps 1,2,4,8,16 only; reason surfaced; healthy row unaffected', async () => {
    expect(RESILIENCE_CONFIG.backoffMaxSkippedSweeps).toBe(96);
    const { pool, state } = fakePool([
      { id: 'poison-row', content: 'POISON body' },
      { id: 'healthy-row', content: 'ordinary body' },
    ]);
    const attemptedOn: number[] = [];
    for (let sweep = 1; sweep <= 20; sweep++) {
      const before = attemptsFor('POISON');
      const r = await ReembedWorker.runOnce(pool);
      if (attemptsFor('POISON') > before) attemptedOn.push(sweep);
      if (sweep === 3) expect(r.tables!.contexts.deferred).toBe(1);
    }
    expect(attemptedOn).toEqual([1, 2, 4, 8, 16]);
    expect(state.find((s) => s.id === 'healthy-row')!.embedded).toBe(true);

    const [entry] = ReembedWorker.backoff.snapshot();
    expect(entry).toMatchObject({ key: 'contexts:poison-row', failures: 5 });
    expect(entry.reason).toMatch(/zero-norm|degenerate/i);

    // An edit to the row's text is a new input: eligible on the very next sweep.
    state.find((s) => s.id === 'poison-row')!.content = 'POISON body, edited';
    const before = attemptsFor('POISON');
    await ReembedWorker.runOnce(pool);
    expect(attemptsFor('POISON')).toBe(before + 1);
  });

  test('an embedder OUTAGE does not back rows off: attempted on the very next sweep after recovery', async () => {
    // Under vitest a backend throw falls through to the mock embedder; production has no mock,
    // so turn the fallback off for this test (embeddingsAllowMock reads env per call).
    const prior = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    try {
      const { pool, state } = fakePool([{ id: 'outage-row', content: 'OUTAGE body' }]);
      backend.outage = true;
      for (let sweep = 1; sweep <= 20; sweep++) await ReembedWorker.runOnce(pool);
      const outageAttempts = attemptsFor('OUTAGE');
      expect(outageAttempts).toBeGreaterThan(0); // witness: the outage path actually ran

      backend.outage = false; // embedder recovers
      const r = await ReembedWorker.runOnce(pool);
      expect(r.tables!.contexts).toMatchObject({ done: 1, failed: 0, deferred: 0 }); // the very next sweep heals it
      expect(state[0].embedded).toBe(true);
      expect(outageAttempts).toBe(20); // and it was retried on every outage sweep
      expect(ReembedWorker.backoff.snapshot()).toHaveLength(0);
    } finally {
      if (prior.VITEST === undefined) delete process.env.VITEST; else process.env.VITEST = prior.VITEST;
      if (prior.NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior.NODE_ENV;
    }
  });

  test('control: cap 0 → the failing row is attempted every sweep (pre-fix behaviour)', async () => {
    const { pool } = fakePool([{ id: 'poison-row', content: 'POISON body' }]);
    const ledger = new ReembedBackoff(0);
    const args = { apply: true, force: false, batchSize: 100, allProjects: true, understandTarget: false, backoff: ledger };
    for (let sweep = 1; sweep <= 20; sweep++) {
      ledger.beginSweep();
      await backfillTable(backfillSpec('contexts'), null, args, pool);
      ledger.endSweep();
    }
    expect(attemptsFor('POISON')).toBe(20);
  });

  test('a row that leaves the needs-reembed set is forgotten', async () => {
    const { pool, state } = fakePool([{ id: 'poison-row', content: 'POISON body' }]);
    await ReembedWorker.runOnce(pool);
    expect(ReembedWorker.backoff.snapshot()).toHaveLength(1);
    state[0].embedded = true; // healed elsewhere (e.g. an update re-embedded it)
    await ReembedWorker.runOnce(pool);
    expect(ReembedWorker.backoff.snapshot()).toHaveLength(0);
  });
});
