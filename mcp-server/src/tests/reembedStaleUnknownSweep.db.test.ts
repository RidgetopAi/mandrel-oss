/**
 * W1.6 — the re-embed self-heal set uses the content/embedded hash pair, and the
 * worker drains it GRADUALLY under a named per-sweep cap. DB-backed: the real engine
 * (reembedBackfill) and the real ReembedWorker against the disposable migrated ci_* DB; ONLY the
 * embedder is replaced, by a deterministic call-counting stub.
 *
 * PROVES (observed DB values):
 *   1. five states — fresh / stale / unknown / NULL-vector / decision — one pass selects exactly
 *      stale + unknown + NULL-vector (+ the decision only because it was NULL); every processed
 *      context ends content_hash = embedded_hash; the fresh row is NOT re-embedded (stub call
 *      count + its vector and hashes unchanged).
 *   2. cap = 2 with 5 rows needing work: sweep 1 processes exactly 2 (the two oldest), sweep 2 the
 *      next 2, sweep 3 the last 1; the stale+unknown gauge falls 5 -> 3 -> 1 -> 0. The cap is
 *      read from RESILIENCE_CONFIG: default 500 and the env override are both asserted.
 *
 * Mutation critic (see task report): (a) revert needsReembedSql to `col IS NULL OR degenerate`
 * -> test 1 selects only the NULL-vector row; (b) drop the maxRows cap -> sweep 1 processes all 5.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { patternEmbedding, embedDim, activeEmbeddingColumn } from './helpers/embedGeometry.js';

vi.unmock('crypto');
vi.unmock('node:crypto');

const embedMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => {
      embedMock.calls++;
      return { embedding: patternEmbedding(), dimensions: patternEmbedding().length, model: 'stub' };
    }),
  },
}));

import { db } from '../config/database.js';
import { buildContextEmbeddingText } from '../handlers/context.js';
import { hashEmbedText } from '../services/contextEmbedHash.js';
import { backfillAllTables } from '../services/reembedBackfill.js';
import { ReembedWorker } from '../services/reembedWorker.js';
import { RESILIENCE_CONFIG } from '../config/resilienceConfig.js';

const STAMP = Date.now();
const COL = activeEmbeddingColumn();
let projectId = '';

/** A vector the stub never returns, so "was re-embedded" is observable on the row itself. */
function sentinelVector(): string {
  const v = new Array(embedDim()).fill(0);
  v[1] = 1;
  return `[${v.join(',')}]`;
}
const patternVec = () => `[${patternEmbedding().join(',')}]`;

let seq = 0;
/** Oldest-first deterministic ordering: each seeded row is one minute newer than the last. */
async function seedContext(
  tag: string,
  opts: { vector: 'sentinel' | 'null'; contentHash: string | null; embeddedHash: string | null },
): Promise<{ id: string; text: string }> {
  const content = `${tag} ${STAMP}`;
  const id = (await db.query(
    `INSERT INTO contexts (project_id, context_type, content, tags, ${COL}, content_hash, embedded_hash, created_at)
     VALUES ($1, 'note', $2, ARRAY['w16'], $3::vector, $4, $5, now() - interval '1 day' + ($6 || ' minutes')::interval)
     RETURNING id`,
    [projectId, content, opts.vector === 'null' ? null : sentinelVector(), opts.contentHash, opts.embeddedHash, String(seq++)],
  )).rows[0].id;
  return { id, text: buildContextEmbeddingText('note', ['w16'], content) };
}

async function row(id: string) {
  return (await db.query(
    `SELECT ${COL}::text AS vec, content_hash, embedded_hash FROM contexts WHERE id = $1`, [id],
  )).rows[0] as { vec: string | null; content_hash: string | null; embedded_hash: string | null };
}

beforeAll(async () => {
  projectId = (await db.query(
    `INSERT INTO projects (name, description) VALUES ($1, 'w1.6 stale/unknown sweep') RETURNING id`,
    [`w16-sweep-${STAMP}`],
  )).rows[0].id;
});
beforeEach(async () => {
  embedMock.calls = 0;
  await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
});
afterAll(async () => {
  if (projectId) {
    await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
  }
  await db.end();
});

describe('W1.6 — hash-pair-aware heal set', () => {
  test('one pass selects stale + unknown + NULL-vector (+ the NULL decision), never the fresh row', async () => {
    const freshText = buildContextEmbeddingText('note', ['w16'], `fresh ${STAMP}`);
    const fresh = await seedContext('fresh', { vector: 'sentinel', contentHash: hashEmbedText(freshText), embeddedHash: hashEmbedText(freshText) });
    const stale = await seedContext('stale', { vector: 'sentinel', contentHash: 'c'.repeat(64), embeddedHash: 'e'.repeat(64) });
    const unknown = await seedContext('unknown', { vector: 'sentinel', contentHash: null, embeddedHash: null });
    const nullVec = await seedContext('nullvec', { vector: 'null', contentHash: null, embeddedHash: null });
    const needDec = (await db.query(
      `INSERT INTO technical_decisions (project_id, decision_type, title, description, rationale, ${COL})
       VALUES ($1, 'architecture', $2, 'd', 'r', NULL) RETURNING id`, [projectId, `needs ${STAMP}`])).rows[0].id;
    const okDec = (await db.query(
      `INSERT INTO technical_decisions (project_id, decision_type, title, description, rationale, ${COL})
       VALUES ($1, 'architecture', $2, 'd', 'r', $3::vector) RETURNING id`, [projectId, `ok ${STAMP}`, sentinelVector()])).rows[0].id;
    const freshBefore = await row(fresh.id);
    const okDecBefore = (await db.query(`SELECT ${COL}::text AS v FROM technical_decisions WHERE id=$1`, [okDec])).rows[0].v;

    const stats = await backfillAllTables(projectId, { apply: true, force: false, batchSize: 50, allProjects: false, understandTarget: false });

    expect(stats.contexts.total, 'selected: stale + unknown + NULL-vector, not fresh').toBe(3);
    expect(stats.contexts.done).toBe(3);
    expect(stats.decisions.total, 'only the decision that already needed it').toBe(1);
    expect(embedMock.calls, '3 contexts + 1 decision; the fresh row costs no embed call').toBe(4);

    for (const r of [stale, unknown, nullVec]) {
      const after = await row(r.id);
      expect(after.vec).toBe(patternVec());
      expect(after.embedded_hash).toBe(hashEmbedText(r.text));
      expect(after.content_hash, 'processed row: content_hash = embedded_hash').toBe(after.embedded_hash);
    }
    expect(await row(fresh.id)).toEqual(freshBefore);
    expect((await db.query(`SELECT ${COL} IS NOT NULL AS f FROM technical_decisions WHERE id=$1`, [needDec])).rows[0].f).toBe(true);
    expect((await db.query(`SELECT ${COL}::text AS v FROM technical_decisions WHERE id=$1`, [okDec])).rows[0].v).toBe(okDecBefore);

    // A second pass finds nothing: a drained row leaves the set.
    embedMock.calls = 0;
    const again = await backfillAllTables(projectId, { apply: true, force: false, batchSize: 50, allProjects: false, understandTarget: false });
    expect(again.contexts.total).toBe(0);
    expect(embedMock.calls).toBe(0);
  });
});

describe('W1.6 — per-sweep cap drains the backlog gradually', () => {
  test('cap 2, 5 rows needing work: 2, then 2, then 1; stale+unknown gauge 5 -> 3 -> 1 -> 0', async () => {
    const saved = RESILIENCE_CONFIG.workerMaxRowsPerSweep;
    RESILIENCE_CONFIG.workerMaxRowsPerSweep = 2;
    try {
      const rows = [
        await seedContext('s1', { vector: 'sentinel', contentHash: 'a'.repeat(64), embeddedHash: 'b'.repeat(64) }),
        await seedContext('u1', { vector: 'sentinel', contentHash: null, embeddedHash: null }),
        await seedContext('s2', { vector: 'sentinel', contentHash: 'a'.repeat(64), embeddedHash: 'c'.repeat(64) }),
        await seedContext('u2', { vector: 'sentinel', contentHash: null, embeddedHash: null }),
        await seedContext('n1', { vector: 'null', contentHash: null, embeddedHash: null }),
      ];
      const healed = async () => (await Promise.all(rows.map((r) => row(r.id)))).map((r) => r.embedded_hash !== null && r.vec === patternVec());

      // The test project is the only source of work only if the shared DB has no foreign backlog.
      const s1 = await ReembedWorker.runOnce();
      expect(s1.tables!.contexts.done).toBe(2);
      expect(s1.tables!.contexts.needing).toBe(5);
      expect(s1.tables!.contexts.staleUnknownRemaining).toBe(3);
      expect(await healed()).toEqual([true, true, false, false, false]); // oldest-first
      expect(embedMock.calls).toBe(2);

      const s2 = await ReembedWorker.runOnce();
      expect(s2.tables!.contexts.done).toBe(2);
      expect(s2.tables!.contexts.staleUnknownRemaining).toBe(1);
      expect(await healed()).toEqual([true, true, true, true, false]);

      const s3 = await ReembedWorker.runOnce();
      expect(s3.tables!.contexts.done).toBe(1);
      expect(s3.tables!.contexts.staleUnknownRemaining).toBe(0);
      expect(ReembedWorker.getStatus().lastSweep?.staleUnknownRemaining).toBe(0);
      expect(ReembedWorker.getStatus().maxRowsPerSweep).toBe(2);
      for (const r of rows) {
        const a = await row(r.id);
        expect(a.content_hash).toBe(a.embedded_hash);
      }
    } finally {
      RESILIENCE_CONFIG.workerMaxRowsPerSweep = saved;
    }
  });

  test('the cap is a named config: default 500, MANDREL_REEMBED_WORKER_MAX_ROWS_PER_SWEEP overrides, garbage falls back', async () => {
    const ENV = 'MANDREL_REEMBED_WORKER_MAX_ROWS_PER_SWEEP';
    const prev = process.env[ENV];
    const load = async () => { vi.resetModules(); return (await import('../config/resilienceConfig.js')).RESILIENCE_CONFIG.workerMaxRowsPerSweep; };
    try {
      delete process.env[ENV];
      expect(await load()).toBe(500);
      process.env[ENV] = '2';
      expect(await load()).toBe(2);
      process.env[ENV] = 'not-a-number';
      expect(await load()).toBe(500);
      process.env[ENV] = '0';
      expect(await load()).toBe(500);
    } finally {
      if (prev === undefined) delete process.env[ENV]; else process.env[ENV] = prev;
    }
  });
});
