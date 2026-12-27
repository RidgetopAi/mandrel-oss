/**
 * The trust model — declared ONCE.
 *
 * Before this module the band vocabulary, the config shape and defaults, the outcome
 * mappers and the band/score/abstain math lived in mcp-server (the canonical model) AND
 * were re-declared by the Command backend (a mirror held equal by a parity test that
 * loaded mcp-server source off disk) AND re-typed by the Command frontend. They now live
 * here and every service imports them.
 *
 * Contracts reads NO env: every function that needs knobs takes a REQUIRED `config`.
 * Each service builds its own config over TRUST_DEFAULTS from the MANDREL_TRUST_* env
 * names (mcp-server config/trustConfig.ts; Command backend config/treewalkerTrustConfig.ts).
 */

/** The trust bands, most→least trustworthy (the display order). */
export const TRUST_BANDS = [
  'trusted',
  'ok',
  'unproven',
  'stale',
  'superseded',
  'contradicted',
] as const;
export type TrustBand = (typeof TRUST_BANDS)[number];

/** The trust knobs. */
export interface TrustConfig {
  /** Weight of the outcome signal in the blended score. */
  weightOutcome: number;
  /** Weight of the freshness signal in the blended score. */
  weightFreshness: number;
  /** Freshness half-life in days (> 0). */
  freshnessHalflifeDays: number;
  /** Score at/above which a record with outcome evidence is `trusted`. */
  trustedAt: number;
  /** Freshness or score below this → `stale`. */
  staleBelow: number;
  /** Score below this → abstain. */
  abstainBelow: number;
  /** Counted outcomes needed before the outcome signal exists. */
  minOutcomeSamples: number;
  /** Multiplier in [0,1] applied to the score of a soft-superseded record. */
  softSupersedeDemotion: number;
}

/** The default value of every trust knob. */
export const TRUST_DEFAULTS: Readonly<TrustConfig> = Object.freeze({
  weightOutcome: 0.6,
  weightFreshness: 0.4,
  freshnessHalflifeDays: 30,
  trustedAt: 0.66,
  staleBelow: 0.4,
  abstainBelow: 0.4,
  minOutcomeSamples: 1,
  softSupersedeDemotion: 0.5,
});

/**
 * The belief adjudicator's provenance stamp. A `supersedes` edge whose created_by is THIS
 * value is a SOFT (auto) supersession; any other `supersedes` edge is DECLARED and hard-caps.
 */
export const BELIEF_EDGE_CREATED_BY = 'auto:belief-adjudicator';

/** The OUT edge types over which a record inherits downstream ground-truth outcome. */
export const OUTCOME_OUT_EDGE_TYPES = ['informs', 'decided_by', 'learned_from'] as const;

/** One downstream ground-truth outcome, mapped to [0,1] (null = ignored, not a zero). */
export interface OutcomeSample {
  value: number | null;
  source: 'decision' | 'task';
}

/** The signals the trust math blends. */
export interface TrustCoreSignals {
  outcomes: OutcomeSample[];
  ageDays: number;
  supersededDeclared: boolean;
  supersededSoft: boolean;
  contradicted: boolean;
}

/** The core verdict (plus the intermediates callers explain). */
export interface TrustVerdict {
  band: TrustBand;
  score: number;
  abstain: boolean;
  /** Aggregated outcome signal (score null when below minOutcomeSamples). */
  outcome: { score: number | null; samples: number };
  /** freshness = 0.5^(age/halflife) in (0,1]. */
  freshness: number;
  /** A soft supersession was applied (declared wins over soft). */
  softApplied: boolean;
}

/** freshness = 0.5^(age/halflife); age clamped >= 0. */
export function freshnessFromAge(ageDays: number, config: TrustConfig): number {
  const age = Math.max(0, ageDays);
  return Math.pow(0.5, age / config.freshnessHalflifeDays);
}

/** Mean of counted outcomes; below minOutcomeSamples → null score. */
export function aggregateOutcome(
  outcomes: OutcomeSample[],
  config: TrustConfig,
): { score: number | null; samples: number } {
  const counted = outcomes.filter((o) => o.value !== null) as { value: number }[];
  const samples = counted.length;
  if (samples < config.minOutcomeSamples) return { score: null, samples };
  return { score: counted.reduce((acc, o) => acc + o.value, 0) / samples, samples };
}

/** decision.outcome_status → [0,1] | null (too_early / unknown / null → no evidence, not a zero). */
export function mapDecisionOutcome(status: string | null | undefined): number | null {
  switch (status) {
    case 'successful':
      return 1;
    case 'mixed':
      return 0.5;
    case 'failed':
      return 0;
    default:
      return null;
  }
}

/**
 * task.status → [0,1] | null. `cancelled` maps to NULL, not 0: a
 * cancellation says the work STOPPED, not that the idea was WRONG; measured, a task reap
 * cancelled 10 tasks and zero were failures. Absence of evidence must not be recorded as
 * evidence of failure — null contributes NO sample, which is not a sample worth zero.
 */
export function mapTaskOutcome(status: string | null | undefined): number | null {
  switch (status) {
    case 'completed':
      return 1;
    default:
      return null;
  }
}

/**
 * The one trust core: caps → outcome → freshness → blend → soft demotion → band → abstain.
 */
export function trustVerdict(signals: TrustCoreSignals, config: TrustConfig): TrustVerdict {
  const outcome = aggregateOutcome(signals.outcomes, config);
  const freshness = freshnessFromAge(signals.ageDays, config);

  const declared = signals.supersededDeclared;
  const soft = signals.supersededSoft && !declared;

  let score: number;
  if (outcome.score === null) {
    score = freshness; // cold-start: lean on freshness alone
  } else {
    const wo = config.weightOutcome;
    const wf = config.weightFreshness;
    const denom = wo + wf;
    score = denom > 0 ? (wo * outcome.score + wf * freshness) / denom : (outcome.score + freshness) / 2;
  }
  if (soft) score = score * config.softSupersedeDemotion;

  let band: TrustBand;
  if (declared) {
    band = 'superseded';
  } else if (signals.contradicted) {
    band = 'contradicted';
  } else if (freshness < config.staleBelow || score < config.staleBelow) {
    band = 'stale';
  } else if (outcome.score === null) {
    band = 'unproven';
  } else if (score >= config.trustedAt) {
    band = 'trusted';
  } else {
    band = 'ok';
  }

  const abstain = score < config.abstainBelow || declared || signals.contradicted;
  return { band, score, abstain, outcome, freshness, softApplied: soft };
}
