/**
 * contextsRepo INSERT contract (W3.2 punch 12).
 *
 * Drives the REAL contextHandler.storeContext against the migrated run database with the
 * embedder mocked to THROW (so the vector is null and the coordinates are 0, 0, 0) and a
 * spy on the `query` method of the db from config/database.ts. Pins the context INSERT:
 *   (a) its text (whitespace-collapsed) equals a literal committed here — the origin/main
 *       statement, with activeEmbeddingColumn() as its only substitution;
 *   (b) it carries exactly 14 parameters, in the pinned order.
 *
 * Run against a throwaway migrated DB (DATABASE_* env), never the production database.
 */

import { describe, test, expect, afterAll, beforeAll, vi } from 'vitest';

vi.unmock('crypto');
vi.unmock('node:crypto');

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => {
      throw new Error('embedder down (contextsRepoInsert contract)');
    }),
  },
}));

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../config/database.js';
import { contextHandler } from '../handlers/context.js';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';
import { hashEmbedText } from '../services/contextEmbedHash.js';

const STAMP = Date.now();
let projectId: string;

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

// The origin/main statement, whitespace-collapsed. ${activeEmbeddingColumn()} is the ONLY substitution.
const EXPECTED_INSERT_SQL =
  `INSERT INTO contexts ( project_id, session_id, context_type, content, ` +
  `${activeEmbeddingColumn()}, relevance_score, tags, metadata, ` +
  `vector_x, vector_y, vector_z, mapping_method, mapped_at, ` +
  `content_hash, embedded_hash ` +
  `) VALUES ($1, $2, $3, $4, $5::vector, $6, $7, $8, $9, $10, $11, $12, CURRENT_TIMESTAMP, $13, $14) ` +
  `RETURNING id, created_at, content, tags`;

describe('contextsRepo.insertContext via storeContext', () => {
  beforeAll(async () => {
    projectId = (
      await db.query(
        `INSERT INTO projects (name, description) VALUES ($1, 'contextsRepo insert contract') RETURNING id`,
        [`ctxrepo-insert-${STAMP}`]
      )
    ).rows[0].id;
  });

  afterAll(async () => {
    try {
      if (projectId) {
        await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
      }
    } finally {
      await db.end();
    }
  });

  test('exactly one INSERT INTO contexts: pinned text and the 14 pinned parameters', async () => {
    const spy = vi.spyOn(db, 'query');
    let stored;
    let calls: unknown[][] = [];
    try {
      stored = await contextHandler.storeContext({
        projectId,
        type: 'completion',
        content: '  contextsRepo insert contract body  ',
        tags: ['  Repo-Insert ', 'contract'],
        metadata: { probe: 'ctxrepo' },
      });
      calls = [...spy.mock.calls];
    } finally {
      spy.mockRestore();
    }

    const inserts = calls.filter(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('INSERT INTO contexts')
    );
    expect(inserts).toHaveLength(1);
    const [text, params] = inserts[0] as [string, unknown[]];

    // (a) statement text
    expect(collapse(text)).toBe(EXPECTED_INSERT_SQL);

    // (b) parameters
    expect(params).toHaveLength(14);
    expect(params[0]).toBe(projectId);
    expect(typeof params[1] === 'string' || params[1] === null).toBe(true); // session id
    expect(params[2]).toBe('completion');
    expect(params[3]).toBe('contextsRepo insert contract body'); // trimmed content
    expect(params[4]).toBeNull(); // vector (embedder threw)
    expect(params[5]).toBe(5);
    expect(params[6]).toEqual(stored.tags); // normalized tags
    expect(Array.isArray(params[6])).toBe(true);
    expect(params[6]).toContain('contract');
    expect(params[7]).toBe(JSON.stringify(JSON.parse(params[7] as string))); // metadata JSON text
    expect(JSON.parse(params[7] as string)).toMatchObject({ probe: 'ctxrepo' });
    expect(params.slice(8, 12)).toEqual([0, 0, 0, 'umap']);
    expect(typeof params[12]).toBe('string');
    expect((params[12] as string).length).toBeGreaterThan(0);
    expect(params[13]).toBeNull(); // embedded_hash: no vector written

    // The RETURNING list feeds the returned entry (tags included).
    expect(stored.id).toBeTruthy();
    expect(stored.tags).toEqual(params[6]);
    expect(hashEmbedText).toBeTypeOf('function');
  });

  // Location pin: the statement lives in repos/contextsRepo, not the handler. This is the
  // clause that FAILS at origin/main (module absent, INSERT still in the handler).
  test('the INSERT lives in repos/contextsRepo and not in handlers/context.ts', async () => {
    const repo = await import('../repos/contextsRepo.js');
    expect(repo.insertContext).toBeTypeOf('function');
    expect(repo.insertContext.length).toBe(2); // (q, values) — q has no default

    const handlerSrc = readFileSync(
      fileURLToPath(new URL('../handlers/context.ts', import.meta.url)),
      'utf8'
    );
    expect(handlerSrc).not.toContain('INSERT INTO contexts');
    const repoSrc = readFileSync(
      fileURLToPath(new URL('../repos/contextsRepo.ts', import.meta.url)),
      'utf8'
    );
    expect(repoSrc).toContain('INSERT INTO contexts');
  });
});
