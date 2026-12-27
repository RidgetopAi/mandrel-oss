/**
 * The op_events policy registry is held equal to OP_EFFECTS: every op whose effect is not 'read' has an
 * entry, and every entry names an op OP_EFFECTS has (and a non-read one).
 */
import { describe, test, expect } from 'vitest';
import { OP_EFFECTS } from '@mandrel/contracts';
import { OP_EVENT_POLICY, OP_EVENT_POLICIES, opEventPolicyOf } from '../config/opEventPolicy.js';

const nonRead = Object.entries(OP_EFFECTS).filter(([, e]) => e !== 'read').map(([k]) => k).sort();
const declared = Object.keys(OP_EVENT_POLICY).sort();

describe('op_events policy registry vs OP_EFFECTS', () => {
  test('no non-read op lacks an entry', () => {
    expect(nonRead.filter((k) => !declared.includes(k))).toEqual([]);
  });
  test('no entry names an op OP_EFFECTS does not have, or a read op', () => {
    expect(declared.filter((k) => !nonRead.includes(k))).toEqual([]);
  });
  test('every value is a known policy', () => {
    for (const v of Object.values(OP_EVENT_POLICY)) expect(OP_EVENT_POLICIES).toContain(v);
  });
  test('bookkeeping writes are meaningful-change', () => {
    expect(OP_EVENT_POLICY.task_renew).toBe('meaningful-change');
    expect(OP_EVENT_POLICY.session_heartbeat).toBe('meaningful-change');
  });
  test('the ops that run on the unit of work today are always', () => {
    for (const op of ['context_store', 'project_create', 'attachment_put', 'attachment_delete'] as const) {
      expect(OP_EVENT_POLICY[op]).toBe('always');
    }
  });
  test('lookup is own-keys only', () => {
    expect(opEventPolicyOf('toString')).toBeUndefined();
    expect(opEventPolicyOf('nope')).toBeUndefined();
    expect(opEventPolicyOf('task_renew')).toBe('meaningful-change');
  });
});
