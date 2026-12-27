/**
 * Lazy gateway paging contract: the lazy envelope publishes ONLY `limit` and `offset`, and only
 * on gateways with a list/search action whose op schema accepts them. Every other optional
 * param stays one discover.explain away.
 */
import { describe, test, expect } from 'vitest';
import { buildAdvertisedTools } from '../server/registerMcpHandlers.js';
import { allGatewayActionKeys, resolveGatewayAction } from '../config/gatewayResolver.js';
import { LAZY_PAGING_PARAMS, LAZY_PAGING_ACTIONS } from '../config/gatewayConfig.js';
import { buildInputSchema } from '../config/toolDefinitions.js';
import { validateToolArguments } from '../middleware/validation.js';

// The decision's rule, stated literally.
const RULE_PARAMS = ['limit', 'offset'];
const RULE_ACTIONS = ['list', 'search'];

function measuredPairs(): Array<{ gateway: string; action: string; param: string }> {
  const out: Array<{ gateway: string; action: string; param: string }> = [];
  for (const key of allGatewayActionKeys()) {
    const [gateway, action] = key.split('.');
    if (!RULE_ACTIONS.includes(action)) continue;
    const res = resolveGatewayAction(gateway, action)!;
    const props = (buildInputSchema(res.opId as any, {}).properties ?? {}) as Record<string, unknown>;
    for (const param of RULE_PARAMS) if (param in props) out.push({ gateway, action, param });
  }
  return out;
}

describe('lazy gateway paging params', () => {
  const lazy = buildAdvertisedTools(true, 'gateway', 'lazy');
  const envelope = (gw: string) => lazy.find((t) => t.name === gw)!.inputSchema.properties as Record<string, any>;
  const pairs = measuredPairs();

  test('config names the same params and actions as the rule', () => {
    expect([...LAZY_PAGING_PARAMS].sort()).toEqual([...RULE_PARAMS].sort());
    expect([...LAZY_PAGING_ACTIONS].sort()).toEqual([...RULE_ACTIONS].sort());
  });

  test('at least 8 measured pairs, including project.list limit and offset (accepted by validation)', () => {
    expect(pairs.length).toBeGreaterThanOrEqual(8);
    expect(pairs).toContainEqual({ gateway: 'project', action: 'list', param: 'limit' });
    expect(pairs).toContainEqual({ gateway: 'project', action: 'list', param: 'offset' });
    expect(() => validateToolArguments('project_list', { limit: 5, offset: 20 })).not.toThrow();
  });

  test('every measured pair is published on its gateway envelope', () => {
    for (const { gateway, action, param } of pairs) {
      expect(envelope(gateway)[param], `${gateway}.${action} ${param} not advertised`).toBeDefined();
    }
  });

  test('no envelope property beyond `action` is anything but a lifted hint or a paging param of that gateway', () => {
    for (const t of lazy) {
      const props = t.inputSchema.properties as Record<string, any>;
      if (!['discover', 'context', 'task', 'decision', 'project', 'session', 'graph'].includes(t.name)) continue;
      const paging = new Set(pairs.filter((p) => p.gateway === t.name).map((p) => p.param));
      for (const [name, schema] of Object.entries(props)) {
        if (name === 'action') continue;
        const lifted = typeof schema?.description === 'string' && schema.description.startsWith('REQUIRED for');
        expect(lifted || paging.has(name), `${t.name}.${name} is neither lifted nor paging`).toBe(true);
      }
    }
  });
});
