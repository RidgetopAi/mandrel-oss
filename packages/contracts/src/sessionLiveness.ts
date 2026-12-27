/**
 * Session liveness — the one declaration of the five-state rule (live / quiet / lost / dormant /
 * ended) and of the five thresholds it reads. The MCP server (`session list` / `session get`)
 * and the Command backend (the Sessions page) both derive a session's state from here, so one
 * session cannot read two ways.
 *
 * Only the rule and the default thresholds live here. Reading env, and which env names carry
 * each threshold, stays in each service: this module reads no process state, so `deriveSessionLiveness`
 * takes its config as a required argument.
 *
 * THE RULES (open = ended_at IS NULL; ages in seconds, activity age from last_activity_at
 * falling back to started_at):
 *   ENDED   ended_at set.
 *   LOST    at least one EXPLICIT heartbeat, explicit age > the lost threshold, AND no content
 *           activity within liveActivityWithinSec. Only an explicit `session heartbeat` call is a
 *           promise to keep beating; a beat the server derives from requests on a connection proves
 *           activity but its absence proves nothing, so a session whose only beats are presence
 *           beats can never be LOST. The lost threshold is lostAfterSec, or — when the latest
 *           explicit beat declared a cadence — that cadence + cadenceGraceSec.
 *   QUIET   heartbeat (any source) fresh (age <= heartbeatFreshSec) AND activity age >= quietAfterSec.
 *   LIVE    heartbeat fresh and not quiet.
 *   LEGACY  everything else (never heartbeated, the grace band, a stale presence-only beat, an
 *           explicit-stale-but-writing session): activity age <= liveActivityWithinSec is LIVE,
 *           older is DORMANT, unknown activity is LIVE.
 */

/** The five states a session can be in. */
export type SessionLiveness = 'live' | 'quiet' | 'lost' | 'dormant' | 'ended';

/** The five thresholds, in seconds. */
export interface SessionLivenessConfig {
  /** A heartbeat this young (<=) counts as fresh: the owner is alive. */
  heartbeatFreshSec: number;
  /** A fresh-heartbeat session with no content activity for >= this long is QUIET. */
  quietAfterSec: number;
  /** An explicit heartbeat older than this (with no recent activity) is LOST. */
  lostAfterSec: number;
  /** The legacy rule: activity within this window is LIVE, older is DORMANT. */
  liveActivityWithinSec: number;
  /** Slack added to a DECLARED cadence before LOST fires. */
  cadenceGraceSec: number;
}

/** The timestamps and declared cadence a session row carries. */
export interface SessionLivenessInput {
  ended_at?: Date | string | null;
  /** Latest beat of ANY source (explicit call or connection presence). */
  last_heartbeat_at?: Date | string | null;
  /** Latest EXPLICIT `session heartbeat` call only. NULL/absent = never explicit. */
  last_explicit_heartbeat_at?: Date | string | null;
  /** Cadence declared by the latest explicit heartbeat. NULL/absent = none. */
  expect_next_within_sec?: number | string | null;
  last_activity_at?: Date | string | null;
  started_at?: Date | string | null;
}

/** The derived state plus the ages it was derived from. */
export interface SessionLivenessResult {
  liveness: SessionLiveness;
  /** Seconds since the last heartbeat of any source, or null if the session never heartbeated. */
  heartbeat_age_sec: number | null;
  /** Seconds since the last EXPLICIT heartbeat, or null if none was ever made. */
  explicit_heartbeat_age_sec: number | null;
  /** Seconds since the last content activity (falls back to started_at), or null if unknown. */
  activity_age_sec: number | null;
}

/** The shipped thresholds, in seconds. Services build their env-overridable config on these. */
export const SESSION_LIVENESS_DEFAULTS: Readonly<SessionLivenessConfig> = {
  heartbeatFreshSec: 180,
  quietAfterSec: 600,
  lostAfterSec: 600,
  liveActivityWithinSec: 1800,
  cadenceGraceSec: 300,
};

function ageSec(v: Date | string | null | undefined, nowMs: number): number | null {
  if (v === null || v === undefined) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, Math.round((nowMs - t) / 1000));
}

/** The explicit-heartbeat age beyond which a session is LOST: a declared cadence + grace, else lostAfterSec. */
function lostThresholdSec(row: SessionLivenessInput, cfg: SessionLivenessConfig): number {
  const declared = row.expect_next_within_sec;
  if (declared === null || declared === undefined) return cfg.lostAfterSec;
  const n = Number(declared);
  return Number.isFinite(n) && n > 0 ? n + cfg.cadenceGraceSec : cfg.lostAfterSec;
}

/** Pure: row + clock + thresholds in, state and ages out. */
export function deriveSessionLiveness(
  row: SessionLivenessInput,
  now: Date,
  cfg: SessionLivenessConfig
): SessionLivenessResult {
  const nowMs = now.getTime();
  const hbAge = ageSec(row.last_heartbeat_at, nowMs);
  const explicitAge = ageSec(row.last_explicit_heartbeat_at, nowMs);
  const actAge = ageSec(row.last_activity_at ?? row.started_at, nowMs);
  const result = (liveness: SessionLiveness): SessionLivenessResult => ({
    liveness,
    heartbeat_age_sec: hbAge,
    explicit_heartbeat_age_sec: explicitAge,
    activity_age_sec: actAge,
  });

  if (row.ended_at) return result('ended');

  // Content activity is proof of life too: a stale explicit heartbeat must not poison a session
  // that is demonstrably writing. LOST needs BOTH a stale EXPLICIT heartbeat and no activity
  // within the live window. Presence beats never enter this test.
  if (
    explicitAge !== null &&
    explicitAge > lostThresholdSec(row, cfg) &&
    !(actAge !== null && actAge <= cfg.liveActivityWithinSec)
  ) {
    return result('lost');
  }

  if (hbAge !== null && hbAge <= cfg.heartbeatFreshSec) {
    return result(actAge !== null && actAge >= cfg.quietAfterSec ? 'quiet' : 'live');
  }

  if (actAge === null) return result('live');
  return result(actAge <= cfg.liveActivityWithinSec ? 'live' : 'dormant');
}
