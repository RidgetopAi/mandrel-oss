import { describe, test, expect } from 'vitest';
import { positionalResponseLines, type PositionalReport } from '../services/positionalMint.js';
import { NOT_ON_BRANCH_WARNING_CODE, NOT_ON_BRANCH_WARNING_TEXT } from '../config/notOnBranchConfig.js';

function report(warnings: PositionalReport['warnings']): PositionalReport {
  return {
    membership: { minted: false, reason: 'no-position' },
    position: null, keyRefusal: null, multiName: false, trunk: false, namedTaskIds: [],
    edges: [], offer: null, warnings, autoOpened: false, revertedToTrunk: false, atTrunk: false,
  };
}

describe('positionalResponseLines — not-on-branch warning', () => {
  test('renders the warning text for the unpositioned case', () => {
    const text = positionalResponseLines(
      report([{ code: NOT_ON_BRANCH_WARNING_CODE, text: NOT_ON_BRANCH_WARNING_TEXT }]),
      '12345678-aaaa-bbbb-cccc-000000000000'
    );
    expect(text).toContain(NOT_ON_BRANCH_WARNING_TEXT);
    expect(text).toContain('branch_open');
  });

  test('renders nothing of it when there is no such warning', () => {
    expect(positionalResponseLines(report([]), '12345678-aaaa')).not.toContain('not on a branch');
  });
});
