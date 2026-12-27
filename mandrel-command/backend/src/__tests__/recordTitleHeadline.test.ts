/**
 * recordTitleHeadline — the Command backend's headline path runs the ONE rule declared in
 * @mandrel/contracts. Replaces recordHeadlineDrift.test.ts, which compared
 * the old mirror's source with mcp-server's; there is no mirror to compare any more, so this
 * asserts BEHAVIOUR through `contextTitle`, with the same literals the mcp-server contract
 * test runs through its re-export. Needs no DB.
 */

import { RECORD_HEADLINE_DEFAULTS } from '@mandrel/contracts';
import {
  CONTEXT_TITLE_PREVIEW_CHARS,
  EMPTY_CONTEXT_TITLE,
  contextTitle,
} from '../services/recordTitle';

const ELLIPSIS = '…';

describe('recordTitle — literal cases through the backend path', () => {
  it('a 300-character single sentence clips to 180 characters ending in the ellipsis', () => {
    const out = contextTitle('a'.repeat(300));
    expect(out.length).toBe(180);
    expect(out.endsWith(ELLIPSIS)).toBe(true);
    expect(out).toBe('a'.repeat(179) + ELLIPSIS);
  });

  it('a text whose first sentence ends inside the budget is cut at that sentence', () => {
    const sentence =
      'The guard went red because the mutation landed, the control stayed green, and the ' +
      'unmutated run agreed with both.';
    const out = contextTitle(sentence + ' ' + 'trailing prose that will not fit '.repeat(20));
    expect(out).toBe(sentence + ELLIPSIS);
  });

  it('empty content gives the backend empty title', () => {
    expect(contextTitle('')).toBe(EMPTY_CONTEXT_TITLE);
    expect(contextTitle('  \n \t ')).toBe(EMPTY_CONTEXT_TITLE);
    expect(contextTitle(null)).toBe(EMPTY_CONTEXT_TITLE);
    expect(contextTitle(undefined)).toBe(EMPTY_CONTEXT_TITLE);
    expect(EMPTY_CONTEXT_TITLE).toBe('(context)');
  });

  it('keeps whole words when there is no sentence to cut at', () => {
    const long = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet '.repeat(10);
    const out = contextTitle(long);
    expect(out.length).toBeLessThanOrEqual(180);
    const body = out.slice(0, -ELLIPSIS.length);
    expect(long.startsWith(body)).toBe(true);
    expect(/\s/.test(long.charAt(body.length))).toBe(true);
  });

  it('the back-compat constant IS the shared budget, defaulting to the contracts default', () => {
    expect(CONTEXT_TITLE_PREVIEW_CHARS).toBe(RECORD_HEADLINE_DEFAULTS.maxChars);
    expect(CONTEXT_TITLE_PREVIEW_CHARS).toBe(180);
  });
});
