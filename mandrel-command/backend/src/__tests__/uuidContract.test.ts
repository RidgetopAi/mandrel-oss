/**
 * The uuid rule is declared once, in @mandrel/contracts. The backend's utils/uuid binds to
 * that declaration (never a second literal). No database needed.
 */
import * as contracts from '@mandrel/contracts';
import { UUID_REGEX, isValidUuid } from '../utils/uuid';

describe('utils/uuid binds to the contracts uuid rule', () => {
  it('re-exports the very contracts objects', () => {
    expect(UUID_REGEX).toBe(contracts.UUID_REGEX);
    expect(isValidUuid).toBe(contracts.isValidUuid);
  });

  it('isFullUuid and isValidUuid agree on the same strings', () => {
    const samples = [
      '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',
      'not-a-uuid',
      '3f2504e0-4f89-41d3-9a0c-0305e82c3301 ',
    ];
    for (const s of samples) {
      expect(contracts.isFullUuid(s)).toBe(isValidUuid(s));
    }
    expect(samples.map((s) => isValidUuid(s))).toEqual([true, true, false, false]);
  });
});
