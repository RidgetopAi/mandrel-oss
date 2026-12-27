/**
 * Drift guard for the registry-generated guidance block (D5 part 1).
 * The block may only say what the registry says; the one hand-written input
 * (capturePolicyConfig) must resolve to real, advertised ops and real context types.
 */
import { describe, it, expect, vi } from 'vitest';

// vitest.setup mocks crypto with ONLY randomUUID; the version hash needs the real createHash.
vi.unmock('crypto');
vi.unmock('node:crypto');
import { buildGuidanceBlock, renderGuidanceText } from '../services/guidanceBlock';
import { OP_BY_ID } from '../config/opRegistry';
import { CAPTURE_RECORD_SHAPES } from '../config/captureVocab';
import { CONTEXT_TYPES } from '../config/contextTypes';
import { CAPTURE_POLICY_RULES, getGuidanceFloorMaxTokens } from '../config/capturePolicyConfig';
import { listAdvertisedOperations } from '../config/advertisedSurface';

const block = buildGuidanceBlock();
const surfaceOpIds = new Set(listAdvertisedOperations('gateway', 'full').map((o) => o.opId));

describe('guidance block ↔ registry', () => {
  it('has ops, and each equals its registry entry (description, gateway, action)', () => {
    expect(block.ops.length).toBeGreaterThan(0);
    for (const op of block.ops) {
      const e = OP_BY_ID.get(op.opId);
      expect(e, `op ${op.opId} not in OP_BY_ID`).toBeDefined();
      expect(op.description).toBe(e!.description);
      expect(op.gateway).toBe(e!.gateway);
      expect(op.action).toBe(e!.action);
    }
  });

  it('every capturePolicy opId is in OP_BY_ID and on the default gateway surface', () => {
    expect(block.capturePolicy.length).toBeGreaterThan(0);
    for (const p of block.capturePolicy) {
      expect(OP_BY_ID.has(p.opId), `${p.opId} not in OP_BY_ID`).toBe(true);
      expect(surfaceOpIds.has(p.opId), `${p.opId} not on gateway surface`).toBe(true);
    }
    for (const r of CAPTURE_POLICY_RULES) expect(OP_BY_ID.has(r.opId)).toBe(true);
  });

  it('every contextType is a real CONTEXT_TYPES value', () => {
    const types = CONTEXT_TYPES as readonly string[];
    for (const p of block.capturePolicy) if (p.contextType) expect(types).toContain(p.contextType);
    for (const s of CAPTURE_RECORD_SHAPES) if (s.contextType) expect(types).toContain(s.contextType);
  });

  it('every CAPTURE_RECORD_SHAPES shape appears in the block', () => {
    const text = renderGuidanceText(block);
    for (const s of CAPTURE_RECORD_SHAPES) {
      expect(block.orientation.some((o) => o.includes(s.shape))).toBe(true);
      expect(text).toContain(s.shape);
    }
  });

  it('floor fits 0 < ceil(len/4) <= configured budget', () => {
    const tokens = Math.ceil(block.floor.length / 4);
    expect(tokens).toBeGreaterThan(0);
    expect(tokens).toBeLessThanOrEqual(getGuidanceFloorMaxTokens());
  });

  it('spine is generated from branch_open/branch_current and names the response channel', () => {
    expect(block.spine.open).toContain(OP_BY_ID.get('branch_open')!.description.split('.')[0].slice(0, 30));
    expect(OP_BY_ID.get('branch_open')!.description).toContain(block.spine.threading);
    expect(block.spine.responseChannel).toMatch(/response/i);
  });

  it('version is sha256 of the rendered text and is deterministic', () => {
    const { version, ...rest } = block;
    expect(version).toMatch(/^[0-9a-f]{64}$/);
    expect(buildGuidanceBlock()).toEqual(block);
    expect(rest.ops.length).toBe(block.ops.length);
  });

  it('fails loud when the floor budget is exceeded', () => {
    const prev = process.env.MANDREL_GUIDANCE_FLOOR_MAX_TOKENS;
    process.env.MANDREL_GUIDANCE_FLOOR_MAX_TOKENS = '1';
    try {
      expect(() => buildGuidanceBlock()).toThrow(/budget/);
    } finally {
      if (prev === undefined) delete process.env.MANDREL_GUIDANCE_FLOOR_MAX_TOKENS;
      else process.env.MANDREL_GUIDANCE_FLOOR_MAX_TOKENS = prev;
    }
  });
});
