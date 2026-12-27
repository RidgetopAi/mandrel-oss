import { describe, it, expect } from 'vitest';
import { OUTCOME_FILTER_OPTIONS, OUTCOME_META } from './config';

// Written literally on purpose: the test must fail if the shared declaration moves.
describe('decision outcome statuses — frontend copies', () => {
  it('the outcome filter offers All outcomes then the five outcomes, in the page order', () => {
    expect(OUTCOME_FILTER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))).toEqual([
      { value: 'all', label: 'All outcomes' },
      { value: 'successful', label: 'Successful' },
      { value: 'too_early', label: 'Too early' },
      { value: 'mixed', label: 'Mixed' },
      { value: 'failed', label: 'Failed' },
      { value: 'unknown', label: 'Unknown' },
    ]);
  });

  it('the outcome chip map has exactly the five outcomes', () => {
    expect(Object.keys(OUTCOME_META).sort()).toEqual(
      ['failed', 'mixed', 'successful', 'too_early', 'unknown'],
    );
  });
});
