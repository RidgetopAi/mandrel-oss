/**
 * taskAttentionFilter.test.ts — the server half of the Punch List "Needs attention" filter
 *. Pure: config/taskAttention.ts reaches no database.
 */
import {
  ATTENTION_PICKER_TAGS,
  needsAttentionPredicate,
  parseNeedsAttention,
} from '../config/taskAttention';

describe('parseNeedsAttention', () => {
  it.each(['1', 'true', 'TRUE', ' yes '])('reads %p as on', (v) => {
    expect(parseNeedsAttention(v)).toBe(true);
  });
  it.each([undefined, '', '0', 'false', 'maybe', ['1'], {}, 1])('reads %p as off', (v) => {
    expect(parseNeedsAttention(v)).toBe(false);
  });
});

describe('needsAttentionPredicate', () => {
  const sql = needsAttentionPredicate(7);
  it('binds the picker tag list as the given parameter and inlines no tag literal', () => {
    expect(sql).toContain('t.tags && $7::text[]');
    for (const tag of ATTENTION_PICKER_TAGS) expect(sql).not.toContain(tag);
  });
  it('covers the merge-conflict park and a waitReason', () => {
    expect(sql).toContain(`'mergeConflict'`);
    expect(sql).toContain(`'waitReason'`);
  });
  it('lists the five park tags and NOT the normal dependency wait', () => {
    expect(ATTENTION_PICKER_TAGS).toEqual([
      'picker:contract-defect',
      'picker:evidence-unreachable',
      'picker:not-started-repeated',
      'picker:exhausted',
      'picker:retry-rebase-conflict',
    ]);
    expect(ATTENTION_PICKER_TAGS).not.toContain('picker:dependency-blocked');
  });
});
