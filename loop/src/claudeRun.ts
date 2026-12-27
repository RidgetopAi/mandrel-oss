import { CLAUDE_RUN_CONFIG as R } from './config.js';

export { parseClaudeResult } from './agents/claude.js';
export type { AgentResult as ClaudeResult } from './agents/types.js';

/** Reports one finished Claude run: its role, the punch it served, and its cost (null when not reported). */
export type CostSink = (role: string, punchId: string, costUsd: number | null) => void;

export const formatCost = (usd: number): string => `$${usd.toFixed(R.costDecimals)}`;

/** The one log line per run. */
export function costLine(role: string, punchId: string, costUsd: number | null): string {
  return `${R.logPrefix} role=${role} punch=${punchId} cost=${costUsd === null ? R.unknownCost : formatCost(costUsd)}`;
}

/** Sums the runs of one tick. */
export class CostTally {
  runs = 0;
  totalUsd = 0;
  add(costUsd: number | null): void {
    this.runs += 1;
    if (costUsd !== null) this.totalUsd += costUsd;
  }
}
