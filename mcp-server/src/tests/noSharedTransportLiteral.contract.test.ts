/**
 * A header-less caller is keyed by its own principal, never by a string every other header-less
 * caller shares: neither 'http-default' nor 'default-session' may appear in shipped source.
 *
 * THE POPULATION: every file under mcp-server/src that is not a test (a `tests` path segment or
 * a `.test.` infix). That is the whole shipped population — the build compiles src/ minus those
 * files and nothing else ships as server code. Tests may name a retired string to assert it.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

const SRC = join(__dirname, '..');
const isTest = (rel: string): boolean => rel.split(sep).includes('tests') || rel.includes('.test.');
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((rel) => /\.[cm]?[jt]sx?$/.test(rel) && !isTest(rel));

describe('no shared transport literal in shipped source', () => {
  it('scans a real population', () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files).toContain(join('server', 'healthServer.ts'));
  });

  for (const literal of ['http-default', 'default-session']) {
    it(`finds 0 occurrences of '${literal}'`, () => {
      const hits = files.flatMap((rel) =>
        readFileSync(join(SRC, rel), 'utf8').split('\n').flatMap((line, i) => (line.includes(literal) ? [`${rel}:${i + 1}`] : []))
      );
      expect(hits).toEqual([]);
    });
  }
});
