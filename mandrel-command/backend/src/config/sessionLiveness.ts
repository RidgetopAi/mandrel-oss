/**
 * sessionLiveness (Command backend) — where a session's LIVENESS is decided for the Sessions page.
 *
 * "Live" is not "wrote something recently": the owner PROVES life with
 * `session({action:'heartbeat'})` (stamps `sessions.last_heartbeat_at`, never content activity),
 * and the rule turns the timestamps into one of five states. The rule itself — the five states,
 * the LOST cadence, the legacy activity fallback — and the default thresholds are declared once in
 * `@mandrel/contracts` (`deriveSessionLiveness`, `SESSION_LIVENESS_DEFAULTS`); the MCP server
 * derives from the same declaration.
 *
 * This module supplies the backend's env-built thresholds. No literal threshold appears at any
 * call site — callers pass rows, never numbers.
 */

import {
  SESSION_LIVENESS_DEFAULTS,
  deriveSessionLiveness as deriveSessionLivenessFromContracts,
  type SessionLiveness,
  type SessionLivenessConfig,
  type SessionLivenessInput,
  type SessionLivenessResult,
} from '@mandrel/contracts';

export type { SessionLiveness, SessionLivenessConfig, SessionLivenessInput, SessionLivenessResult };

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

/** The backend's thresholds: the contracts defaults, overridable by the same env names the MCP server reads. */
export const SESSION_LIVENESS_CONFIG: SessionLivenessConfig = {
  heartbeatFreshSec: intFromEnv('MANDREL_SESSION_HEARTBEAT_FRESH_SEC', SESSION_LIVENESS_DEFAULTS.heartbeatFreshSec),
  quietAfterSec: intFromEnv('MANDREL_SESSION_QUIET_AFTER_SEC', SESSION_LIVENESS_DEFAULTS.quietAfterSec),
  lostAfterSec: intFromEnv('MANDREL_SESSION_LOST_AFTER_SEC', SESSION_LIVENESS_DEFAULTS.lostAfterSec),
  liveActivityWithinSec: intFromEnv('MANDREL_SESSION_LIVE_ACTIVITY_WITHIN_SEC', SESSION_LIVENESS_DEFAULTS.liveActivityWithinSec),
  cadenceGraceSec: intFromEnv('MANDREL_SESSION_CADENCE_GRACE_SEC', SESSION_LIVENESS_DEFAULTS.cadenceGraceSec),
};

/** THE liveness derivation, with this backend's thresholds as the default. Pure: row + clock + config in. */
export function deriveSessionLiveness(
  row: SessionLivenessInput,
  now: Date = new Date(),
  cfg: SessionLivenessConfig = SESSION_LIVENESS_CONFIG
): SessionLivenessResult {
  return deriveSessionLivenessFromContracts(row, now, cfg);
}
