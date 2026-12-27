/**
 * Tag caps (length 50, count 20) as enforced through the MCP tool-argument validator.
 * The numbers are written out here on purpose: the test must fail if the shared
 * declaration in @mandrel/contracts moves, not follow it.
 */
import { describe, it, expect, vi } from 'vitest';

// The validator's import graph reaches the database module, which refuses to load without
// connection settings. Nothing here queries, so a stub keeps the test database-free.
vi.mock('../config/database.js', () => ({ db: { query: vi.fn() } }));

import { validateToolArguments } from '../middleware/validation.js';

const store = (tags: string[]) =>
  validateToolArguments('context_store', { content: 'tag cap probe', type: 'code', tags });
const accepts = (tags: string[]) => {
  try {
    store(tags);
    return true;
  } catch {
    return false;
  }
};
const manyTags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

describe('tag caps through validateToolArguments (context_store)', () => {
  it('accepts a 50-character tag', () => {
    expect(accepts(['a'.repeat(50)])).toBe(true);
  });
  it('rejects a 51-character tag', () => {
    expect(accepts(['a'.repeat(51)])).toBe(false);
  });
  it('accepts 20 tags', () => {
    expect(accepts(manyTags(20))).toBe(true);
  });
  it('rejects 21 tags', () => {
    expect(accepts(manyTags(21))).toBe(false);
  });
});
