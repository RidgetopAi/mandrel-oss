/**
 * Context types as enforced through the MCP tool-argument validator. The 12 values are
 * written out here on purpose: the test must fail if the shared declaration in
 * @mandrel/contracts moves, not follow it.
 */
import { describe, it, expect, vi } from 'vitest';

// The validator's import graph reaches the database module, which refuses to load without
// connection settings. Nothing here queries, so a stub keeps the test database-free.
vi.mock('../config/database.js', () => ({ db: { query: vi.fn() } }));

import { CONTEXT_TYPES as CONTRACTS_CONTEXT_TYPES } from '@mandrel/contracts';
import { CONTEXT_TYPES } from '../config/contextTypes.js';
import { validateToolArguments } from '../middleware/validation.js';

const accepts = (type: string): boolean => {
  try {
    validateToolArguments('context_store', { content: 'context type probe', type });
    return true;
  } catch {
    return false;
  }
};

describe('context types through validateToolArguments (context_store)', () => {
  it.each([
    'code', 'decision', 'error', 'discussion', 'planning', 'completion',
    'milestone', 'reflections', 'handoff', 'lessons', 'note', 'report',
  ])('accepts %s', (type) => {
    expect(accepts(type)).toBe(true);
  });

  it.each(['fact', 'research'])('rejects %s', (type) => {
    expect(accepts(type)).toBe(false);
  });
});

describe('single source of truth', () => {
  it('config/contextTypes re-exports the tuple declared in @mandrel/contracts', () => {
    expect(CONTRACTS_CONTEXT_TYPES).toBeDefined();
    expect(CONTEXT_TYPES).toBe(CONTRACTS_CONTEXT_TYPES);
  });
});
