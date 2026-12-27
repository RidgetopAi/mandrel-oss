/** Branch name rule — pure unit tests, no DB. */
import { describe, test, expect } from 'vitest';
import { checkBranchName } from '../services/branchNames.js';
import { BRANCH_NAME_PREFIXES } from '../config/branchNameConfig.js';
import { clipTitle } from '../utils/titleClip.js';

function refusal(name: unknown): string {
  const r = checkBranchName(name);
  expect(r.ok, `expected ${JSON.stringify(name)} to be refused`).toBe(false);
  return r.ok ? '' : r.message;
}

describe('branch name rule', () => {
  test('accepts the two reference names', () => {
    expect(checkBranchName('mandrel-branch-naming')).toEqual({ ok: true, name: 'mandrel-branch-naming' });
    expect(checkBranchName('backstory-panel-issues')).toEqual({ ok: true, name: 'backstory-panel-issues' });
  });

  test('the prefix list is the fixed 11', () => {
    expect([...BRANCH_NAME_PREFIXES]).toEqual([
      'mandrel', 'backstory', 'omarchy', 'omarcade', 'daisy', 'cockpit', 'amp', 'site', 'marketing', 'ops', 'coordinator',
    ]);
  });

  test('an off-list prefix is refused and the text lists all 11 prefixes', () => {
    const msg = refusal('widgets-panel-issues');
    for (const p of BRANCH_NAME_PREFIXES) expect(msg).toContain(p);
    expect(msg).toContain("'widgets'");
  });

  test.each([
    ['uppercase', 'Mandrel-branch-naming'],
    ['underscores', 'mandrel_branch_naming'],
    ['1 word', 'mandrel'],
    ['5 words', 'mandrel-one-two-three-four'],
    ['empty word (double hyphen)', 'mandrel--naming'],
    ['a year word', 'mandrel-2026-plan'],
    ['a year-month', 'mandrel-2026-11'],
    ['a compact date word', 'mandrel-20261104'],
  ])('refuses %s', (_label, name) => {
    const msg = refusal(name);
    expect(msg).toContain('mandrel, backstory'); // the format + prefixes always ride the refusal
  });

  test('4 words is the ceiling and still accepted; digits in a word are fine', () => {
    expect(checkBranchName('ops-fleet-monitor-v2').ok).toBe(true);
    expect(checkBranchName('amp-s3-upload').ok).toBe(true);
  });

  test('non-string is refused', () => {
    refusal(undefined);
    refusal(42);
  });
});

describe('branch name rule — the current project\'s own name is a prefix', () => {
  const ok = (name: string, project: string) => expect(checkBranchName(name, project)).toEqual({ ok: true, name });

  test('project ridgy: ridgy-auth and ridgy-auth-flow-fix are OK', () => {
    ok('ridgy-auth', 'ridgy');
    ok('ridgy-auth-flow-fix', 'ridgy');
  });
  test('project ridgy: bare `ridgy` (one word) and 5 words are refused', () => {
    refusal2('ridgy', 'ridgy');
    refusal2('ridgy-auth-flow-fix-now', 'ridgy');
  });
  test('multi-word project prefixes', () => {
    ok('sk2-canary-replay', 'sk2-canary');
    ok('sk2-canary-replay-fix', 'sk2-canary');
    ok('agent-first-company-x', 'Agent First Company');
    ok('my-cool-app-x', 'my_cool app');
    refusal2('sk2-canary', 'sk2-canary');
  });
  test('another project\'s name is refused and the refusal names the fixed list AND the project prefix', () => {
    const msg = refusal2('other-auth', 'ridgy');
    for (const p of BRANCH_NAME_PREFIXES) expect(msg).toContain(p);
    expect(msg).toContain('ridgy');
  });
  test('a date word after the project prefix is refused', () => {
    expect(refusal2('ridgy-2026', 'ridgy')).toContain('looks like a date');
  });
  test('project my.app has no prefix form: refused, and the refusal says so', () => {
    const msg = refusal2('my-app-x', 'my.app');
    expect(msg).toContain('no valid branch prefix form');
    expect(refusal2('my.app-x', 'my.app')).toContain('no valid branch prefix form');
  });
  test('a 4-word project name leaves no room for a topic: no prefix form', () => {
    expect(refusal2('a-b-c-d', 'a b c d')).toContain('no valid branch prefix form');
  });
  test('fixed prefixes still work inside any project; without a project only the fixed list', () => {
    ok('mandrel-x', 'ridgy');
    expect(checkBranchName('ridgy-auth').ok).toBe(false);
    expect(checkBranchName('ridgy-auth', null).ok).toBe(false);
  });
});

function refusal2(name: unknown, project: string): string {
  const r = checkBranchName(name, project);
  expect(r.ok, `expected ${JSON.stringify(name)} refused in ${project}`).toBe(false);
  return r.ok ? '' : r.message;
}

describe('clipTitle', () => {
  test('appends … only when it cut text', () => {
    expect(clipTitle('short one')).toBe('short one');
    expect(clipTitle('x'.repeat(60))).toBe('x'.repeat(60));
    expect(clipTitle('x'.repeat(61))).toBe('x'.repeat(60) + '…');
  });
});
