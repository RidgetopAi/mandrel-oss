/**
 * TreeWalker trust CONFIG — the Command backend's env-built trust knobs.
 *
 * The trust MODEL (bands, outcome mappers, the band/score/abstain core) is declared once in
 * `@mandrel/contracts` (packages/contracts/src/trust.ts); this module only builds the
 * `TrustConfig` the core takes. It reads the SAME 8 `MANDREL_TRUST_*` env names as
 * mcp-server's config/trustConfig.ts over the contracts `TRUST_DEFAULTS` — a declared
 * residue: the names stay readable in both services so a tuned deployment tunes both
 * surfaces together (a deployment that sets none of them gets identical defaults).
 */
import { TRUST_DEFAULTS, type TrustConfig } from '@mandrel/contracts';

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

/** Read a unit-interval [0,1] env var (a multiplier that must never promote), else `fallback`. */
function envUnit(name: string, fallback: number): number {
  const v = envFloat(name, fallback);
  return v >= 0 && v <= 1 ? v : fallback;
}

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
