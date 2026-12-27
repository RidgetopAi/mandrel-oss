import { ampAdapter } from './amp.js';
import { claudeAdapter } from './claude.js';
import type { AgentAdapter } from './types.js';

export type { AgentAdapter, AgentCommand, AgentResult, AgentRole, AgentRunSpec } from './types.js';

const registry = new Map<string, AgentAdapter>([
  [claudeAdapter.name, claudeAdapter],
  [ampAdapter.name, ampAdapter],
]);

/** Makes an adapter selectable by name. To add an agent, add `agents/<name>.ts` and register it here. */
export function registerAgent(adapter: AgentAdapter): void {
  registry.set(adapter.name, adapter);
}

/** Removes an adapter (tests that register a fake clean up with it). */
export function unregisterAgent(name: string): void {
  registry.delete(name);
}

export const agentNames = (): string[] => [...registry.keys()];

export const getAgent = (name: string): AgentAdapter | undefined => registry.get(name);

/** The adapter for a name config validation already accepted; an unknown name is a bug, so it throws. */
export function requireAgent(name: string): AgentAdapter {
  const a = registry.get(name);
  if (!a) throw new Error(`unknown agent "${name}" (known: ${agentNames().join(', ')})`);
  return a;
}
