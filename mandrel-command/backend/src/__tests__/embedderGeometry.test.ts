/**
 * embeddingColumn.ts reads the embedder geometry from @mandrel/contracts. Pins that every
 * key resolves the declared column and dimensions, the default key, the unknown-key throw,
 * and that a column override renames the column and never the dimensions.
 */
import { EMBEDDER_GEOMETRY, EMBEDDER_KEYS } from '@mandrel/contracts';
import {
  activeEmbedderKey,
  activeEmbeddingColumn,
  activeEmbeddingDimensions,
  knownEmbedderKeys,
} from '../config/embeddingColumn';

const VARS = ['MANDREL_EMBEDDER', 'MANDREL_MINILM_COLUMN', 'MANDREL_GEMMA_COLUMN'] as const;

describe('embeddingColumn reads the contracts embedder geometry', () => {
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

  it('knownEmbedderKeys() is the contracts key list', () => {
    expect(knownEmbedderKeys()).toEqual(EMBEDDER_KEYS);
  });

  it.each([...EMBEDDER_KEYS])('%s resolves the contracts column and dimensions', (key) => {
    process.env.MANDREL_EMBEDDER = key;
    expect(activeEmbedderKey()).toBe(key);
    expect(activeEmbeddingColumn()).toBe(EMBEDDER_GEOMETRY[key].column);
    expect(activeEmbeddingDimensions()).toBe(EMBEDDER_GEOMETRY[key].dimensions);
  });

  it('unset MANDREL_EMBEDDER means gemma', () => {
    expect(activeEmbedderKey()).toBe('gemma');
  });

  it('an unknown key throws naming the valid keys, from all three readers', () => {
    process.env.MANDREL_EMBEDDER = 'nope';
    const valid = EMBEDDER_KEYS.join(', ');
    for (const read of [activeEmbedderKey, activeEmbeddingColumn, activeEmbeddingDimensions]) {
      expect(read).toThrow(new RegExp(`Valid values: ${valid}`));
    }
  });

  it('a column override renames the column, not the dimensions', () => {
    process.env.MANDREL_EMBEDDER = 'gemma';
    process.env.MANDREL_GEMMA_COLUMN = 'embedding_gemma_override';
    expect(activeEmbeddingColumn()).toBe('embedding_gemma_override');
    expect(activeEmbeddingDimensions()).toBe(EMBEDDER_GEOMETRY.gemma.dimensions);
  });
});
