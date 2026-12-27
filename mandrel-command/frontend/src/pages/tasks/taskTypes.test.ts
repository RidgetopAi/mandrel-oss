import { describe, it, expect } from 'vitest';
import { TASK_TYPES, TYPE_OPTIONS } from './config';

// Written literally on purpose: Command does not import the canonical list from elsewhere.
const CANONICAL = ['feature', 'bug', 'refactor', 'test', 'review', 'docs', 'devops', 'general'];
const asSet = (xs: readonly string[]) => [...new Set(xs)].sort();

describe('task types — frontend copies', () => {
  it('TASK_TYPES is the canonical eight', () => {
    expect(asSet(TASK_TYPES)).toEqual(asSet(CANONICAL));
  });
  it('the drawer Type select offers review', () => {
    expect(TYPE_OPTIONS.some((o) => o.value === 'review')).toBe(true);
  });
});
