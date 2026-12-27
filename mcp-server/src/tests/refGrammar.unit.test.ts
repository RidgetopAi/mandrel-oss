import { describe, expect, it } from 'vitest';
import { REF_PREFIX, REF_SLUG_PATTERN } from '@mandrel/contracts';
import { isValidRefTag, parseRefSlug } from '../utils/refs.js';

describe('named-ref grammar (no database)', () => {
  it('REF_PREFIX is ref:', () => {
    expect(REF_PREFIX).toBe('ref:');
  });

  it.each(['ref:resume', 'ref:cp-gaps', 'ref:audit-retrieval-2'])('accepts %s', (tag) => {
    expect(isValidRefTag(tag)).toBe(true);
  });

  it.each(['ref:Resume', 'ref:-bad', 'ref:a--b', 'ref:my resume', 'ref:'])('rejects %s', (tag) => {
    expect(isValidRefTag(tag)).toBe(false);
  });

  it('parseRefSlug extracts the slug', () => {
    expect(parseRefSlug('ref:resume')).toBe('resume');
  });

  it('the contracts slug pattern accepts cp-gaps and rejects Bad', () => {
    expect(REF_SLUG_PATTERN.test('cp-gaps')).toBe(true);
    expect(REF_SLUG_PATTERN.test('Bad')).toBe(false);
  });
});
