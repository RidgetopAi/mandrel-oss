/**
 * TRUST MODEL v1 — the config (Mandrel Core Redesign T2b).
 *
 * THE MOAT (spec §4 Capability 3 + §8.1 "Trust model v1"): every recalled record carries
 * whether to TRUST it — blended from outcome-validated reliability (not age). This module
 * is the SINGLE home for every trust weight / threshold / half-life.
 *
 * STANDING PRINCIPLE (the operator, binds this + all future builds): NO HARDCODED VARIABLES.
 * Every knob the trust math touches lives HERE — a named value with an operator-approved
 * default + a one-line doc comment + an env override — never a literal buried in the
 * trust service. This mirrors recallConfig.ts (T1) and edgeTypes.ts (T2a): the config is
 * the contract, the code reads it. The whole point of the model is that it is TUNABLE
 * (the eval gate can sweep any knob via env with zero code edit).
 *
 * Env reads happen at module load with a safe fallback (bad/missing → the default),
 * exactly like recallConfig.envInt and handlers/context.ts:envFloat.
 */

import {
  TRUST_BANDS,
  TRUST_DEFAULTS,
  type TrustBand,
  type TrustConfig,
} from '@mandrel/contracts';

// The band vocabulary and the config SHAPE are declared once in @mandrel/contracts and
// re-exported here under the same names. The env reads below stay literal (the docs:config
// generator only sees src/config literals); each default is the contracts TRUST_DEFAULTS value.
export { TRUST_BANDS, type TrustBand, type TrustConfig };

/** Read a finite-number env var, falling back to `fallback` on missing/garbage. */
function envFloat(name: string, fallback: number): number {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

/** Read a positive-finite env var (e.g. a half-life in days), else `fallback`. */
function envPositive(name: string, fallback: number): number {
  const v = envFloat(name, fallback);
  return v > 0 ? v : fallback;
}

/** Read a positive-integer env var (e.g. a sample count), else `fallback`. */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

/**
 * Read a unit-interval [0,1] env var (a multiplier that must never PROMOTE a record),
 * else `fallback`. Out-of-range / garbage → fallback. Used for the soft-supersede
 * demotion multiplier: a demotion is a *shrink*, so > 1 (a promotion) or < 0 is nonsense
 * and is rejected rather than silently trusted.
 */
function envUnit(name: string, fallback: number): number {
  const v = envFloat(name, fallback);
  return v >= 0 && v <= 1 ? v : fallback;
}


/**
 * THE LIVE CONFIG — read once at module load. Defaults are the operator-approved §8.1
 * "Trust model v1" values; every one is env-overridable for the eval sweep.
 */
export const TRUST_CONFIG: TrustConfig = {
  weightOutcome: envFloat('MANDREL_TRUST_WEIGHT_OUTCOME', TRUST_DEFAULTS.weightOutcome),
  weightFreshness: envFloat('MANDREL_TRUST_WEIGHT_FRESHNESS', TRUST_DEFAULTS.weightFreshness),
  freshnessHalflifeDays: envPositive('MANDREL_TRUST_FRESHNESS_HALFLIFE_DAYS', TRUST_DEFAULTS.freshnessHalflifeDays),
  trustedAt: envFloat('MANDREL_TRUST_TRUSTED_AT', TRUST_DEFAULTS.trustedAt),
  staleBelow: envFloat('MANDREL_TRUST_STALE_BELOW', TRUST_DEFAULTS.staleBelow),
  abstainBelow: envFloat('MANDREL_TRUST_ABSTAIN_BELOW', TRUST_DEFAULTS.abstainBelow),
  minOutcomeSamples: envInt('MANDREL_TRUST_MIN_OUTCOME_SAMPLES', TRUST_DEFAULTS.minOutcomeSamples),
  softSupersedeDemotion: envUnit('MANDREL_TRUST_SOFT_SUPERSEDE_DEMOTION', TRUST_DEFAULTS.softSupersedeDemotion),
};



/** A compact human hint per band (emoji + word) for the text channel. */
export const TRUST_BAND_HINT: Record<TrustBand, string> = {
  trusted: '✅ trusted',
  ok: '🟢 ok',
  unproven: '🌱 unproven',
  stale: '🕸️ stale',
  superseded: '⛔ superseded',
  contradicted: '⚠️ contradicted',
};

/** The record types a trust outcome may be read from — the vocabulary behind
 *  services/trust.ts OUTCOME_TARGET_TYPES. Lives in config (named, single-sourced) so the
 *  load-time guard in trust.ts is testable by re-importing with a widened list. 'context'
 *  must never appear here: a context spine carries no outcome (D1a). */
export const OUTCOME_TARGET_TYPE_VOCABULARY = ['decision', 'task'] as const;

export type OutcomeTargetTypeName = (typeof OUTCOME_TARGET_TYPE_VOCABULARY)[number];

/** Table + status column each outcome target type is read from (keyed by type so a new
 *  entry in OUTCOME_TARGET_TYPES cannot compile without a read path). The single table
 *  registry; trustReadsRepo imports it. */
export const OUTCOME_TARGET_TABLES: Record<OutcomeTargetTypeName, { table: string; statusCol: string }> = {
  decision: { table: 'technical_decisions', statusCol: 'outcome_status' },
  task: { table: 'tasks', statusCol: 'status' },
};
