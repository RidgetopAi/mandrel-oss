/**
 * sessionLiveness (mcp-server) — the session LIVENESS state for `session list` / `session get`.
 *
 * The rule (live / quiet / lost / dormant / ended) and its default thresholds are declared once,
 * in `@mandrel/contracts` (`deriveSessionLiveness`, `SESSION_LIVENESS_DEFAULTS`); the Command
 * backend derives from the same declaration. This module supplies this service's env-built
 * thresholds (SESSION_CONFIG) and returns the state alone.
 */

import {
  deriveSessionLiveness as deriveSessionLivenessResult,
  type SessionLiveness,
  type SessionLivenessConfig,
  type SessionLivenessInput,
} from '@mandrel/contracts';
import { SESSION_CONFIG } from '../../../../config/sessionConfig.js';

export type { SessionLiveness, SessionLivenessInput };

/** Pure: row + clock + thresholds in, one of the five states out. */
export function deriveSessionLiveness(
  row: SessionLivenessInput,
  now: Date = new Date(),
  cfg: SessionLivenessConfig = SESSION_CONFIG
): SessionLiveness {
  return deriveSessionLivenessResult(row, now, cfg).liveness;
}
