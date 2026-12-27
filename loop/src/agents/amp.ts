import { AMP_AGENT_CONFIG as A } from '../config.js';
import type { AgentAdapter, AgentCommand, AgentResult, AgentRunSpec } from './types.js';

/** The last stdout line that is a JSON object of the result type, or null. Lines that are not JSON are skipped. */
function lastResult(stdout: string): Record<string, unknown> | null {
  let hit: Record<string, unknown> | null = null;
  for (const line of stdout.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const obj: unknown = JSON.parse(t);
      if (typeof obj === 'object' && obj !== null && (obj as Record<string, unknown>).type === A.resultType) hit = obj as Record<string, unknown>;
    } catch {
      /* not a stream line */
    }
  }
  return hit;
}

/**
 * Reads `amp -x --stream-json` stdout. Success is decided from the result message, never the exit code: an
 * `is_error` result or a subtype other than success is a failure naming the subtype, and a stream with no
 * result message is a failure. Amp reports no cost.
 */
export function parseAmpResult(stdout: string): AgentResult {
  const r = lastResult(stdout);
  if (!r) return { text: '', costUsd: null, error: A.noResultMessage };
  const text = typeof r.result === 'string' ? r.result : '';
  const subtype = typeof r.subtype === 'string' ? r.subtype : 'unknown';
  if (r.is_error === true || subtype !== A.successSubtype) {
    return { text, costUsd: null, error: `amp result ${subtype}${r.is_error === true ? ' (is_error)' : ''}${text ? `: ${text}` : ''}` };
  }
  return { text, costUsd: null };
}

export const ampAdapter: AgentAdapter = {
  name: A.name,
  binFor: (env) => env[A.binEnv] || A.defaultBin,
  buildCommand(spec: AgentRunSpec): AgentCommand {
    return { bin: ampAdapter.binFor(spec.env), args: [...A.args], input: spec.brief };
  },
  parseResult: parseAmpResult,
  requiredEnv: [A.apiKeyEnv],
  modelSelectionError: A.modelSelectionError,
};
