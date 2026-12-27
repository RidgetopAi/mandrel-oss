/**
 * Task types as enforced through the MCP tool-argument validator. The values are written
 * out here on purpose: the test must fail if the shared declaration in @mandrel/contracts
 * moves, not follow it.
 */
import { describe, it, expect, vi } from 'vitest';

// The validator's import graph reaches the database module, which refuses to load without
// connection settings. Nothing here queries, so a stub keeps the test database-free.
vi.mock('../config/database.js', () => ({ db: { query: vi.fn() } }));

import { TASK_TYPES as CONTRACTS_TASK_TYPES } from '@mandrel/contracts';
import { TASK_TYPES, canonicalTaskType } from '../config/taskPriorityConfig.js';
import { validateToolArguments } from '../middleware/validation.js';

const PROJECT_ID = '6a1cf00d-0278-4c44-9e01-9e56a374c48c';

const ARGS: Record<string, (type: string) => Record<string, unknown>> = {
  task_create: (type) => ({ title: 'task type probe', type }),
  task_update: (type) => ({ taskId: PROJECT_ID, type }),
};

const accepts = (tool: string, type: string): boolean => {
  try {
    validateToolArguments(tool, ARGS[tool](type));
    return true;
  } catch {
    return false;
  }
};

describe.each(['task_create', 'task_update'])('task types through validateToolArguments (%s)', (tool) => {
  it.each([
    'feature', 'bug', 'refactor', 'test', 'review', 'docs', 'devops', 'general',
    'bugfix', 'documentation',
  ])('accepts %s', (type) => {
    expect(accepts(tool, type)).toBe(true);
  });

  it.each(['testing', 'critical', 'database'])('rejects %s', (type) => {
    expect(accepts(tool, type)).toBe(false);
  });
});

describe('canonicalTaskType', () => {
  it('maps the two coerced spellings to their canonical type', () => {
    expect(canonicalTaskType('bugfix')).toBe('bug');
    expect(canonicalTaskType('documentation')).toBe('docs');
  });
});

describe('single source of truth', () => {
  it('config/taskPriorityConfig re-exports the tuple declared in @mandrel/contracts', () => {
    expect(CONTRACTS_TASK_TYPES).toBeDefined();
    expect(TASK_TYPES).toBe(CONTRACTS_TASK_TYPES);
  });
});
