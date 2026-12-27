/**
 * The embedder geometry is declared ONCE, in @mandrel/contracts, and embeddingConfig.ts
 * reads it. This file pins the declaration (literals on purpose: the declaration IS the
 * assertion) and that embedders() takes every key's column default and dimensions from it,
 * while the column env override renames the column and never the dimensions.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMBEDDER_GEOMETRY, EMBEDDER_KEYS, isEmbedderKey } from '@mandrel/contracts';
import { embedders } from '../config/embeddingConfig.js';

const VARS = ['MANDREL_MINILM_COLUMN', 'MANDREL_GEMMA_COLUMN'] as const;

describe('embedder geometry (contracts) and embeddingConfig', () => {
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const v of VARS) {
      saved.set(v, process.env[v]);
      delete process.env[v];
    }
  });
  afterEach(() => {
    for (const v of VARS) {
      const was = saved.get(v);
      if (was === undefined) delete process.env[v];
      else process.env[v] = was;
    }
  });

  it('declares the geometry', () => {
    expect(EMBEDDER_GEOMETRY).toEqual({
      // eslint-disable-next-line no-restricted-syntax -- pins the declaration's own width
      minilm: { column: 'embedding', dimensions: 1536 },
      // eslint-disable-next-line no-restricted-syntax -- pins the declaration's own width
      gemma: { column: 'embedding_gemma', dimensions: 768 },
    });
    expect(EMBEDDER_KEYS).toEqual(['gemma', 'minilm']);
  });

  it('isEmbedderKey accepts own keys only', () => {
    expect(isEmbedderKey('gemma')).toBe(true);
    expect(isEmbedderKey('minilm')).toBe(true);
    expect(isEmbedderKey('')).toBe(false);
    expect(isEmbedderKey('toString')).toBe(false);
    expect(isEmbedderKey('nope')).toBe(false);
  });

  it('embedders() has exactly the declared keys, with the declared column and dimensions', () => {
    const specs = embedders();
    expect(Object.keys(specs).sort()).toEqual([...EMBEDDER_KEYS]);
    for (const k of EMBEDDER_KEYS) {
      expect(specs[k].column).toBe(EMBEDDER_GEOMETRY[k].column);
      expect(specs[k].dimensions).toBe(EMBEDDER_GEOMETRY[k].dimensions);
    }
  });

  it('a column override renames the column, not the dimensions', () => {
    process.env.MANDREL_GEMMA_COLUMN = 'embedding_gemma_override';
    const gemma = embedders().gemma;
    expect(gemma.column).toBe('embedding_gemma_override');
    expect(gemma.dimensions).toBe(EMBEDDER_GEOMETRY.gemma.dimensions);
  });
});
