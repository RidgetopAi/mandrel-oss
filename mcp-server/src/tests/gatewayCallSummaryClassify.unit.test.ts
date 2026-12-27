/**
 * Call summary classifies a gateway call by the op its action resolves to.
 * Expected effects come from opEffect on the resolved opId; only the fail-closed 'write' is literal.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { opEffect } from '../config/opRegistry.js';
import { resolveGatewayAction } from '../config/gatewayResolver.js';

// The classifier's import chain (projectBinding -> database config) reads DATABASE_NAME at module
// load; no connection is opened. Stubbed in beforeAll, restored in afterAll, modules imported after.
let countGatewayCall: typeof import('../identity/gatewayCall.js').countGatewayCall;
let countCall: typeof import('../identity/buildTransportCall.js').countCall;
let flushCallSummary: typeof import('../identity/callSummary.js').flushCallSummary;
let projectRefParams: typeof import('../services/projectBinding.js').projectRefParams;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', 'mandrel_unit_no_connection');
  ({ countGatewayCall } = await import('../identity/gatewayCall.js'));
  ({ countCall } = await import('../identity/buildTransportCall.js'));
  ({ flushCallSummary } = await import('../identity/callSummary.js'));
  ({ projectRefParams } = await import('../services/projectBinding.js'));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const resolved = (g: string, a: string): string => {
  const r = resolveGatewayAction(g, a);
  if (!r) throw new Error(`unresolved ${g}.${a}`);
  return r.opId;
};
const one = () => {
  const f = flushCallSummary();
  expect(f.cells).toHaveLength(1);
  return f.cells[0];
};
const obs = (toolName: string, args: unknown) => ({ toolName, args, identified: false });

beforeEach(() => void flushCallSummary());
afterEach(() => void flushCallSummary());

describe('gateway call classification in the call summary', () => {
  test('search records the resolved op effect (read), store records its (write)', () => {
    countGatewayCall(undefined, obs('context', { action: 'search' }));
    expect(one().effect).toBe(opEffect(resolved('context', 'search')));
    countGatewayCall(undefined, obs('context', { action: 'store' }));
    expect(one().effect).toBe(opEffect(resolved('context', 'store')));
  });

  test('search is read and store is write (guards the registry premise)', () => {
    expect(opEffect(resolved('context', 'search'))).not.toBe(opEffect(resolved('context', 'store')));
  });

  test('explicitProject follows the resolved op project parameter', () => {
    // find a gateway action whose op declares a project param
    const cands: Array<[string, string]> = [['context', 'search'], ['context', 'store'], ['task', 'list'], ['project', 'info']];
    const hit = cands.find(([g, a]) => projectRefParams(resolved(g, a)).length > 0);
    expect(hit, 'a gateway op with a project param').toBeDefined();
    const [g, a] = hit!;
    const param = projectRefParams(resolved(g, a))[0];
    countGatewayCall(undefined, obs(g, { action: a, [param]: 'proj' }));
    expect(one().explicitProject).toBe(true);
    countGatewayCall(undefined, obs(g, { action: a, [param]: '   ' }));
    expect(one().explicitProject).toBe(false);
    countGatewayCall(undefined, obs(g, { action: a }));
    expect(one().explicitProject).toBe(false);
  });

  test('unknown action and no action fail closed to write', () => {
    countGatewayCall(undefined, obs('context', { action: 'no-such-action' }));
    expect(one().effect).toBe('write');
    countGatewayCall(undefined, obs('context', {}));
    expect(one().effect).toBe('write');
    countGatewayCall(undefined, obs('context', { action: 7 }));
    expect(one().effect).toBe('write');
  });

  test('a flat call by a read op flat name keeps its effect', () => {
    const flat = resolved('context', 'search'); // opId == flat tool name
    countCall('mcp', 'none', undefined, obs(flat, {}));
    expect(one().effect).toBe(opEffect(flat));
  });
});
