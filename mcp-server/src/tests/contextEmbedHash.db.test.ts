/**
 * CONTEXTS content_hash / embedded_hash — a stale embedding is a DB fact
 * (mandrel-refactor W1.1 remainder, prerequisite for the W1.6 sweep).
 * DB-backed: the real writer (contextHandler.storeContext / updateContext) and the real
 * backfill loop against the disposable migrated ci_* DB; only the embedder is stubbed.
 *
 * WHAT IT PROVES (observed DB values, not code reading):
 *   1. store  -> content_hash = sha256(THE EMBED TEXT) (not the raw content: the two differ in this
 *      fixture), embedded_hash = content_hash, isEmbeddingStale = false.
 *   2. edit content -> content_hash CHANGES, embedded_hash is left until the embedding is written;
 *      with the embedder DOWN the row is STALE (a persisted fact); with it up they are equal again.
 *   3. a degraded store (embedder down) -> content_hash set, embedded_hash NULL -> stale.
 *   4. a pre-122 row (NULL/NULL) is "unknown", NOT stale, and is absent from the stale index set.
 *   5. the backfill loop stamps embedded_hash with the hash of the text it embedded.
 *
 * Mutation critic (see the task report): (a) drop `embedded_hash` from the embedding write in
 * updateContext -> test 2 reports stale forever; (b) hash raw content instead of the embed text
 * -> every equality-to-embed-text assertion fails.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { patternEmbedding } from './helpers/embedGeometry.js';

vi.unmock('crypto');
vi.unmock('node:crypto');

const embedMock = vi.hoisted(() => ({ fail: false }));
vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => {
      if (embedMock.fail) throw new Error('embedder down (test)');
      return { embedding: patternEmbedding(), dimensions: patternEmbedding().length, model: 'stub' };
    }),
  },
}));

import { createHash } from 'node:crypto';
import { db } from '../config/database.js';
import { contextHandler, buildContextEmbeddingText } from '../handlers/context.js';
import { hashEmbedText, isEmbeddingStale, CONTEXT_STALE_SQL_PREDICATE } from '../services/contextEmbedHash.js';
import { backfillSpec, backfillTable } from '../services/reembedBackfill.js';

const STAMP = Date.now();
let projectId: string;

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
async function hashes(id: string) {
  const r = await db.query('SELECT content_hash, embedded_hash FROM contexts WHERE id = $1', [id]);
  return r.rows[0] as { content_hash: string | null; embedded_hash: string | null };
}

beforeAll(async () => {
  projectId = (await db.query(
    `INSERT INTO projects (name, description) VALUES ($1, 'context embed hash contract') RETURNING id`,
    [`embedhash-P-${STAMP}`],
  )).rows[0].id;
});
beforeEach(() => { embedMock.fail = false; });
afterAll(async () => {
  if (projectId) {
    await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
  }
});

describe('contexts content_hash / embedded_hash', () => {
  test('store: content_hash = sha256(embed text, NOT raw content); embedded_hash equal; not stale', async () => {
    const content = `Embed hash fixture ${STAMP}: the embed text adds type, tags and a title line.`;
    const stored = await contextHandler.storeContext({ projectId, type: 'note', content, tags: ['hashtag'] });
    const embedText = buildContextEmbeddingText('note', ['hashtag'], content);
    expect(embedText).not.toBe(content); // the fixture where raw and embed text differ
    const h = await hashes(stored.id);
    expect(h.content_hash).toBe(sha(embedText));
    expect(h.content_hash).not.toBe(sha(content));
    expect(h.embedded_hash).toBe(h.content_hash);
    expect(await isEmbeddingStale(stored.id)).toBe(false);
  });

  test('edit: content_hash changes and the embedded_hash is left until the embedding is written; then equal again', async () => {
    const stored = await contextHandler.storeContext({ projectId, type: 'note', content: `before edit ${STAMP}`, tags: [] });
    const before = await hashes(stored.id);

    // Embedder DOWN: the edit succeeds, the content moved, the old vector is retained => STALE.
    embedMock.fail = true;
    const newContent = `after edit ${STAMP} — different words`;
    await contextHandler.updateContext({ projectId, contextId: stored.id, content: newContent });
    const stale = await hashes(stored.id);
    expect(stale.content_hash).toBe(sha(buildContextEmbeddingText('note', [], newContent)));
    expect(stale.content_hash).not.toBe(before.content_hash);
    expect(stale.embedded_hash).toBe(before.embedded_hash); // left untouched
    expect(await isEmbeddingStale(stored.id)).toBe(true);
    const inSet = await db.query(`SELECT 1 FROM contexts WHERE id = $1 AND ${CONTEXT_STALE_SQL_PREDICATE}`, [stored.id]);
    expect(inSet.rowCount).toBe(1);

    // Embedder UP: a re-embed through the writer makes them equal again.
    embedMock.fail = false;
    await contextHandler.updateContext({ projectId, contextId: stored.id, content: newContent });
    const fresh = await hashes(stored.id);
    expect(fresh.embedded_hash).toBe(fresh.content_hash);
    expect(fresh.content_hash).toBe(stale.content_hash);
    expect(await isEmbeddingStale(stored.id)).toBe(false);
  });

  test('edit (embedder up): content_hash and embedded_hash both move to the new embed text in one edit', async () => {
    const stored = await contextHandler.storeContext({ projectId, type: 'note', content: `tag edit ${STAMP}`, tags: ['a'] });
    await contextHandler.updateContext({ projectId, contextId: stored.id, tags: ['b'] });
    const h = await hashes(stored.id);
    expect(h.content_hash).toBe(sha(buildContextEmbeddingText('note', ['b'], `tag edit ${STAMP}`)));
    expect(h.embedded_hash).toBe(h.content_hash);
  });

  test('a metadata-only edit does not touch either hash', async () => {
    const stored = await contextHandler.storeContext({ projectId, type: 'note', content: `meta only ${STAMP}`, tags: [] });
    const before = await hashes(stored.id);
    await contextHandler.updateContext({ projectId, contextId: stored.id, relevanceScore: 3 });
    expect(await hashes(stored.id)).toEqual(before);
  });

  test('degraded store (embedder down): content_hash set, embedded_hash NULL => stale', async () => {
    embedMock.fail = true;
    const stored = await contextHandler.storeContext({ projectId, type: 'note', content: `degraded ${STAMP}`, tags: [] });
    const h = await hashes(stored.id);
    expect(h.content_hash).toBe(sha(buildContextEmbeddingText('note', [], `degraded ${STAMP}`)));
    expect(h.embedded_hash).toBeNull();
    expect(await isEmbeddingStale(stored.id)).toBe(true);
  });

  test('a pre-122 row (NULL/NULL) is unknown, not stale; unknown id => null', async () => {
    const id = (await db.query(
      `INSERT INTO contexts (project_id, context_type, content) VALUES ($1, 'note', $2) RETURNING id`,
      [projectId, `legacy row ${STAMP}`],
    )).rows[0].id;
    expect(await hashes(id)).toEqual({ content_hash: null, embedded_hash: null });
    expect(await isEmbeddingStale(id)).toBe(false);
    expect(await isEmbeddingStale('00000000-0000-0000-0000-000000000000')).toBeNull();
  });

  test('backfill loop stamps embedded_hash (and the unknown content_hash) from the text it embedded', async () => {
    const content = `needs backfill ${STAMP}`;
    const id = (await db.query(
      `INSERT INTO contexts (project_id, context_type, content, tags) VALUES ($1, 'note', $2, ARRAY['bf']) RETURNING id`,
      [projectId, content],
    )).rows[0].id; // NULL embedding => in the needs-reembed set
    await backfillTable(backfillSpec('contexts'), projectId, { apply: true, force: false, batchSize: 50 } as any);
    const h = await hashes(id);
    expect(h.embedded_hash).toBe(hashEmbedText(buildContextEmbeddingText('note', ['bf'], content)));
    expect(h.content_hash).toBe(h.embedded_hash);
    expect(await isEmbeddingStale(id)).toBe(false);
  });
});
