import { describe, expect, it } from 'vitest';
import { DECISION_STATUSES } from '@mandrel/contracts';
import { DECISION_STATUS_TONE, decisionStatusTone } from './config';

describe('decisionStatusTone', () => {
  it('names exactly the contracts decision statuses', () => {
    expect(Object.keys(DECISION_STATUS_TONE).sort()).toEqual([...DECISION_STATUSES].sort());
  });

  it('tints each real status', () => {
    expect(decisionStatusTone('active')).toBe('green');
    expect(decisionStatusTone('deprecated')).toBe('neutral');
    expect(decisionStatusTone('superseded')).toBe('neutral');
    expect(decisionStatusTone('under_review')).toBe('amber');
  });

  it.each([undefined, 'approved', '', 'constructor'])('reads %j amber', (status) => {
    expect(decisionStatusTone(status)).toBe('amber');
  });
});
