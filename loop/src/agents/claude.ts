import { CLAUDE_RUN_CONFIG as R, CLAUDE_AGENT_CONFIG as A } from '../config.js';
import type { AgentAdapter, AgentCommand, AgentResult, AgentRunSpec } from './types.js';

function resultObject(parsed: unknown): Record<string, unknown> | null {
  if (Array.isArray(parsed)) {
    const hit = parsed.find((e) => typeof e === 'object' && e !== null && (e as Record<string, unknown>).type === R.resultType);
    return hit ? (hit as Record<string, unknown>) : null;
  }
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
}

/**
 * Reads `claude --output-format json` stdout. Anything that is not a JSON result (an older claude, a wrapper
 * printing text) is returned unchanged as the text, with no cost.
 */
export function parseClaudeResult(stdout: string): AgentResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { text: stdout, costUsd: null };
  }
  const obj = resultObject(parsed);
  if (!obj || typeof obj[R.resultKey] !== 'string') return { text: stdout, costUsd: null };
  const cost = obj[R.costKey];
  return { text: obj[R.resultKey] as string, costUsd: typeof cost === 'number' && Number.isFinite(cost) ? cost : null };
}

export const claudeAdapter: AgentAdapter = {
  name: A.name,
  binFor: (env) => env[A.binEnv] || A.defaultBin,
  buildCommand(spec: AgentRunSpec): AgentCommand {
    const flags = A.flags;
    const out = [flags.outputFormat, R.outputFormat];
    const perm = spec.permissionMode === undefined ? [] : [flags.permissionMode, spec.permissionMode];
    const model = spec.model === undefined ? [] : [flags.model, spec.model];
    // Each role's flag order is part of the command line the loop has always run.
    const args =
      spec.role === 'worker' ? [flags.print, ...perm, ...out, ...model] : [flags.print, ...out, ...perm, ...model];
    return { bin: claudeAdapter.binFor(spec.env), args, input: spec.brief };
  },
  parseResult: parseClaudeResult,
  resolveModel: (model) => A.modelAliases[model.toLowerCase()],
};
