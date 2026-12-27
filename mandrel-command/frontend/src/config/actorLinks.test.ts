import { describe, it, expect, vi } from 'vitest';
import { parseActorLinkRules, resolveActorLink } from './actorLinks';

// A test FIXTURE rule — the only place a vendor-shaped URL may appear.
const FIXTURE = JSON.stringify([{ match: '^T-[0-9a-f-]+$', url: 'https://threads.example.test/t/{actor}' }]);

describe('actor link rules', () => {
  it('no rules → no link (default empty, undefined, blank)', () => {
    expect(parseActorLinkRules(undefined)).toEqual([]);
    expect(parseActorLinkRules('')).toEqual([]);
    expect(resolveActorLink(parseActorLinkRules(undefined), 'T-01a0')).toBeNull();
  });

  it('a matching actor resolves to the filled template (declared case preserved)', () => {
    expect(resolveActorLink(parseActorLinkRules(FIXTURE), 'T-01a0-bc')).toBe('https://threads.example.test/t/T-01a0-bc');
  });

  it('a non-matching actor stays plain (null)', () => {
    expect(resolveActorLink(parseActorLinkRules(FIXTURE), 'coordinator')).toBeNull();
  });

  it('the actor is URL-encoded into the template', () => {
    const rules = parseActorLinkRules(JSON.stringify([{ match: '.*', url: 'https://x.example.test/a/{actor}' }]));
    expect(resolveActorLink(rules, 'a b/c?d#e')).toBe('https://x.example.test/a/a%20b%2Fc%3Fd%23e');
  });

  it('drops malformed rules individually and never throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raw = JSON.stringify([
      { match: '(', url: 'https://ok.example.test/{actor}' }, // bad regex
      { match: '.*', url: 'javascript:alert({actor})' }, // non-http(s)
      { match: '.*', url: 'https://no-placeholder.example.test/' },
      { match: '^ok$', url: 'https://good.example.test/{actor}' },
    ]);
    const rules = parseActorLinkRules(raw);
    expect(rules).toHaveLength(1);
    expect(resolveActorLink(rules, 'ok')).toBe('https://good.example.test/ok');
    expect(parseActorLinkRules('not json')).toEqual([]);
    expect(parseActorLinkRules('{"a":1}')).toEqual([]);
    warn.mockRestore();
  });
});
