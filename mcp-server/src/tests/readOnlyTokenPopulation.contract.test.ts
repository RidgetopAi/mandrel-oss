/**
 * READ-ONLY TOKEN SCOPE, WHOLE-REGISTRY POPULATION.
 *
 * The population is READ FROM THE REGISTRY at test time (ALL_OP_IDS + opEffect), so a newly
 * registered write op is covered without editing this file. Two halves:
 *   - routeExecutor, called directly with a `read` token context, refuses every non-read op
 *     (and one unregistered name) with [TOKEN_SCOPE_READ_ONLY];
 *   - the pure decision never refuses an op whose registry effect is `read`.
 */
import { describe, test, expect } from 'vitest';
import { ALL_OP_IDS, opEffect } from '../config/opRegistry.js';
import { routeExecutor } from '../routes/index.js';
import { readOnlyScopeRefusal } from '../middleware/readOnlyTokenScope.js';
import { httpStatusForToolOutcome } from '../utils/mcpErrorStatus.js';

const UNREGISTERED = 'definitely_not_a_registered_op';
const NON_READ = [...ALL_OP_IDS.filter((id) => opEffect(id) !== 'read'), UNREGISTERED];
const READ_OPS = ALL_OP_IDS.filter((id) => opEffect(id) === 'read');

describe('read-token refusal population', () => {
  test('the refused set includes the ops the contract names, and both populations are non-empty', () => {
    for (const op of ['project_switch', 'task_create', 'context_store', 'session_pin']) {
      expect(NON_READ).toContain(op);
    }
    expect(READ_OPS.length).toBeGreaterThan(0);
    expect(READ_OPS).toContain('task_list');
  });

  test.each(NON_READ)('routeExecutor refuses %s for a read token', async (op) => {
    const r = await routeExecutor(op, {}, { connectionId: 'ro-pop-conn', identified: true, tokenRole: 'read' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('[TOKEN_SCOPE_READ_ONLY]');
    expect(httpStatusForToolOutcome({ kind: 'returned', failed: true, result: r } as never)).toBe(403);
  });

  test('the decision refuses no read op, and refuses every other op, only for the read role', () => {
    for (const op of READ_OPS) expect(readOnlyScopeRefusal(op, 'read'), op).toBeNull();
    for (const op of NON_READ) {
      expect(readOnlyScopeRefusal(op, 'read'), op).not.toBeNull();
      for (const role of [undefined, 'worker', 'critic'] as const) expect(readOnlyScopeRefusal(op, role), `${op}/${role}`).toBeNull();
    }
  });
});
