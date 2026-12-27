/**
 * Trust model contract.
 *
 * The trust model is declared ONCE in @mandrel/contracts (packages/contracts/src/trust.ts).
 * This test writes its expectations as LITERALS (not read back from the module under test),
 * and pins that mcp-server's computeTrust derives band / score / abstain from the contracts
 * core rather than re-implementing them. It replaces the deleted Command-backend mirror and
 * its disk-loading parity test.
 */
import { describe, test, expect } from 'vitest';
import {
  TRUST_BANDS,
  TRUST_DEFAULTS,
  mapDecisionOutcome,
  mapTaskOutcome,
  trustVerdict,
  type TrustCoreSignals,
} from '@mandrel/contracts';
import { computeTrust } from '../services/trustModel.js';
import {
  TRUST_BANDS as MCP_TRUST_BANDS,
  TRUST_CONFIG,
} from '../config/trustConfig.js';

const BASE: TrustCoreSignals = {
  outcomes: [],
  ageDays: 0,
  supersededDeclared: false,
  supersededSoft: false,
  contradicted: false,
};

describe('vocabulary', () => {
  test('TRUST_BANDS is the six bands in display order, and mcp re-exports the same tuple', () => {
    expect([...TRUST_BANDS]).toEqual([
      'trusted',
      'ok',
      'unproven',
      'stale',
      'superseded',
      'contradicted',
    ]);
    expect(MCP_TRUST_BANDS).toBe(TRUST_BANDS);
  });

  test('TRUST_DEFAULTS are the approved knob values (literals)', () => {
    expect({ ...TRUST_DEFAULTS }).toEqual({
      weightOutcome: 0.6,
      weightFreshness: 0.4,
      freshnessHalflifeDays: 30,
      trustedAt: 0.66,
      staleBelow: 0.4,
      abstainBelow: 0.4,
      minOutcomeSamples: 1,
      softSupersedeDemotion: 0.5,
    });
  });
});

describe('outcome mappers', () => {
  test('mapDecisionOutcome', () => {
    expect(mapDecisionOutcome('successful')).toBe(1);
    expect(mapDecisionOutcome('mixed')).toBe(0.5);
    expect(mapDecisionOutcome('failed')).toBe(0);
    expect(mapDecisionOutcome('too_early')).toBeNull();
    expect(mapDecisionOutcome('unknown')).toBeNull();
    expect(mapDecisionOutcome(null)).toBeNull();
    expect(mapDecisionOutcome(undefined)).toBeNull();
  });

  test('mapTaskOutcome: completed 1, cancelled is no evidence (null), not a zero', () => {
    expect(mapTaskOutcome('completed')).toBe(1);
    expect(mapTaskOutcome('cancelled')).toBeNull();
    expect(mapTaskOutcome('todo')).toBeNull();
    expect(mapTaskOutcome(null)).toBeNull();
  });
});

interface Fixture {
  name: string;
  signals: TrustCoreSignals;
  band: string;
  score: number;
  abstain: boolean;
}

const FIXTURES: Fixture[] = [
  { name: 'cold-start fresh', signals: BASE, band: 'unproven', score: 1, abstain: false },
  {
    name: 'declared-superseded',
    signals: { ...BASE, supersededDeclared: true },
    band: 'superseded',
    score: 1,
    abstain: true,
  },
  {
    name: 'outcome-proven fresh',
    signals: { ...BASE, outcomes: [{ value: 1, source: 'decision' }] },
    band: 'trusted',
    score: 1,
    abstain: false,
  },
  {
    // one half-life: freshness 0.5; (0.6*1 + 0.4*0.5)/1 = 0.8
    name: 'outcome-proven at one half-life',
    signals: { ...BASE, ageDays: 30, outcomes: [{ value: 1, source: 'task' }] },
    band: 'trusted',
    score: 0.8,
    abstain: false,
  },
  {
    // mixed 0.5, fresh: (0.6*0.5 + 0.4*1) = 0.7 → trusted; at 30d: 0.3+0.2 = 0.5 → ok
    name: 'mixed outcome at one half-life',
    signals: { ...BASE, ageDays: 30, outcomes: [{ value: 0.5, source: 'decision' }] },
    band: 'ok',
    score: 0.5,
    abstain: false,
  },
  {
    // three half-lives: freshness 0.125 < staleBelow
    name: 'cold-start old',
    signals: { ...BASE, ageDays: 90 },
    band: 'stale',
    score: 0.125,
    abstain: true,
  },
  {
    // soft supersession halves the score: 1 * 0.5
    name: 'soft-superseded cold-start',
    signals: { ...BASE, supersededSoft: true },
    band: 'unproven',
    score: 0.5,
    abstain: false,
  },
  {
    name: 'contradicted',
    signals: { ...BASE, contradicted: true },
    band: 'contradicted',
    score: 1,
    abstain: true,
  },
];

describe('trustVerdict and mcp computeTrust agree, on literals', () => {
  for (const f of FIXTURES) {
    test(f.name, () => {
      const core = trustVerdict(f.signals, TRUST_DEFAULTS);
      expect(core.band).toBe(f.band);
      expect(core.score).toBeCloseTo(f.score, 10);
      expect(core.abstain).toBe(f.abstain);

      const mcp = computeTrust(f.signals, TRUST_DEFAULTS);
      expect(mcp.band).toBe(core.band);
      expect(mcp.score).toBe(core.score);
      expect(mcp.abstain).toBe(core.abstain);
      expect(mcp.score).toBeCloseTo(f.score, 10);
    });
  }

  test('the contracts core takes its config as a required argument (a custom config moves the verdict)', () => {
    const strict = { ...TRUST_DEFAULTS, trustedAt: 1.1 };
    const s: TrustCoreSignals = { ...BASE, outcomes: [{ value: 1, source: 'decision' }] };
    expect(trustVerdict(s, strict).band).toBe('ok');
    expect(computeTrust(s, strict).band).toBe('ok');
  });

  test('mcp default config (env-built TRUST_CONFIG) equals TRUST_DEFAULTS when no MANDREL_TRUST_* is set', () => {
    const anySet = Object.keys(process.env).some((k) => k.startsWith('MANDREL_TRUST_'));
    if (anySet) return; // an ambient override is a legitimate difference, not a failure
    expect({ ...TRUST_CONFIG }).toEqual({ ...TRUST_DEFAULTS });
  });
});
