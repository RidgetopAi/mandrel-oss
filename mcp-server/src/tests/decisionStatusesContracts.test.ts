/**
 * Decision statuses as enforced through the MCP tool-argument validator. The values are
 * written out here on purpose: the test must fail if the shared declaration in
 * @mandrel/contracts moves, not follow it.
 */
import { describe, it, expect, vi } from 'vitest';

// The validator's import graph reaches the database module, which refuses to load without
// connection settings. Nothing here queries, so a stub keeps the test database-free.
vi.mock('../config/database.js', () => ({ db: { query: vi.fn() } }));

import {
  DECISION_STATUSES as CONTRACTS_DECISION_STATUSES,
  OUTCOME_STATUSES as CONTRACTS_OUTCOME_STATUSES,
} from '@mandrel/contracts';
import { DECISION_STATUSES, OUTCOME_STATUSES } from '../config/decisionVocab.js';
import { validateToolArguments } from '../middleware/validation.js';

const DECISION_ID = '6a1cf00d-0278-4c44-9e01-9e56a374c48c';

const STATUS_ARGS: Record<string, (status: string) => Record<string, unknown>> = {
  decision_search: (status) => ({ status }),
  decision_update: (status) => ({ decisionId: DECISION_ID, status }),
};
const OUTCOME_ARGS: Record<string, (outcomeStatus: string) => Record<string, unknown>> = {
  decision_search: (outcomeStatus) => ({ outcomeStatus }),
  decision_update: (outcomeStatus) => ({ decisionId: DECISION_ID, outcomeStatus }),
};

const accepts = (tool: string, args: Record<string, unknown>): boolean => {
  try {
    validateToolArguments(tool, args);
    return true;
  } catch {
    return false;
  }
};

describe.each(['decision_search', 'decision_update'])('decision status through validateToolArguments (%s)', (tool) => {
  it.each(['active', 'deprecated', 'superseded', 'under_review'])('accepts status %s', (status) => {
    expect(accepts(tool, STATUS_ARGS[tool](status))).toBe(true);
  });

  it.each(['proposed', 'accepted', 'rejected', 'review'])('rejects status %s', (status) => {
    expect(accepts(tool, STATUS_ARGS[tool](status))).toBe(false);
  });

  it.each(['unknown', 'successful', 'failed', 'mixed', 'too_early'])('accepts outcomeStatus %s', (outcome) => {
    expect(accepts(tool, OUTCOME_ARGS[tool](outcome))).toBe(true);
  });

  it.each(['success', 'pending', 'active'])('rejects outcomeStatus %s', (outcome) => {
    expect(accepts(tool, OUTCOME_ARGS[tool](outcome))).toBe(false);
  });
});

describe('single source of truth', () => {
  it('config/decisionVocab re-exports the tuples declared in @mandrel/contracts', () => {
    expect(CONTRACTS_DECISION_STATUSES).toBeDefined();
    expect(CONTRACTS_OUTCOME_STATUSES).toBeDefined();
    expect(DECISION_STATUSES).toBe(CONTRACTS_DECISION_STATUSES);
    expect(OUTCOME_STATUSES).toBe(CONTRACTS_OUTCOME_STATUSES);
  });
});
