import { describe, it, expect } from 'vitest';
import { planBranchStart, charterContextFor } from '../services/branchCharter.js';
import { validationSchemas } from '../middleware/validation.js';

describe('branchCharter', () => {
  it('unknown name + purpose, no id -> create-charter', () => {
    const p = planBranchStart({ name: 'mandrel-x', purpose: 'P', id: undefined, holder: null });
    expect(p.action).toBe('create-charter');
  });
  it('charterContextFor: planning, branch-charter tag, content prefix', () => {
    const c = charterContextFor('mandrel-x', 'P');
    expect(c.type).toBe('planning');
    expect(c.tags).toContain('branch-charter');
    expect(c.content.startsWith('Branch charter: mandrel-x')).toBe(true);
    expect(c.content).toBe('Branch charter: mandrel-x\n\nP');
  });
  it('held name refuses with an open offer', () => {
    const p = planBranchStart({ name: 'mandrel-x', purpose: 'P', id: undefined, holder: { spineId: 'a' } });
    expect(p).toMatchObject({ action: 'refuse', offer: 'branch_open mandrel-x' });
  });
  it('id + purpose refuses', () => {
    expect(planBranchStart({ name: 'mandrel-x', purpose: 'P', id: 'abcd1234', holder: null }).action).toBe('refuse');
  });
  it('invalid name refuses', () => {
    expect(planBranchStart({ name: 'Bad Name', purpose: 'P', id: undefined, holder: null }).action).toBe('refuse');
  });
  it('no refuse result carries a context', () => {
    const refusals = [
      planBranchStart({ name: 'mandrel-x', purpose: 'P', id: undefined, holder: {} }),
      planBranchStart({ name: 'mandrel-x', purpose: 'P', id: 'abcd1234', holder: null }),
      planBranchStart({ name: 'nope', purpose: 'P', id: undefined, holder: null }),
      planBranchStart({ name: 'mandrel-x', purpose: '  ', id: undefined, holder: null }),
    ];
    for (const r of refusals) {
      expect(r.action).toBe('refuse');
      expect(r).not.toHaveProperty('context');
    }
  });
  it('branch_open zod schema accepts purpose', () => {
    const r = (validationSchemas as any).branch_open.safeParse({ name: 'mandrel-x', purpose: 'P' });
    expect(r.success).toBe(true);
    expect((r as any).data.purpose).toBe('P');
  });
});
