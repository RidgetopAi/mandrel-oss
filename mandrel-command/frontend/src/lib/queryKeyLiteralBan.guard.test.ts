import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

/**
 * Guard: no React Query key may be spelled as an array literal outside lib/queryKeys.ts.
 *
 * POPULATION: every non-test .ts/.tsx file under mandrel-command/frontend/src, EXCEPT
 *   - lib/queryKeys.ts (the one module allowed to spell keys), and
 *   - api/generated/ (machine-generated OpenAPI client).
 * Test files (*.test.ts, *.test.tsx, *.spec.*) are out of the population.
 *
 * FAILS on:
 *   - `queryKey: [`  (same line, or the `[` on a following line), and
 *   - a `[` as the first argument of setQueryData, getQueryData, setQueriesData,
 *     removeQueries, cancelQueries, refetchQueries or prefetchQuery.
 */

const SRC = resolve(__dirname, '..');
const EXEMPT_FILE = join(SRC, 'lib', 'queryKeys.ts');
const GENERATED_DIR = join(SRC, 'api', 'generated') + sep;
const TEST_FILE = /\.(test|spec)\.[tj]sx?$/;

export const LITERAL_KEY_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'queryKey: [', re: /\bqueryKey\s*:\s*\[/g },
  {
    name: 'array literal as first argument of a cache call',
    re: /\b(?:setQueryData|getQueryData|setQueriesData|removeQueries|cancelQueries|refetchQueries|prefetchQuery)\s*(?:<[^()]*>)?\(\s*\[/g,
  },
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (full + sep === GENERATED_DIR) continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(name) && !TEST_FILE.test(name) && full !== EXEMPT_FILE) {
      out.push(full);
    }
  }
  return out;
}

export function findLiteralKeys(text: string): Array<{ line: number; pattern: string }> {
  const hits: Array<{ line: number; pattern: string }> = [];
  for (const { name, re } of LITERAL_KEY_PATTERNS) {
    for (const m of text.matchAll(re)) {
      hits.push({ line: text.slice(0, m.index).split('\n').length, pattern: name });
    }
  }
  return hits;
}

describe('query-key literal ban', () => {
  it('the detector catches every banned shape (guards against a vacuous scan)', () => {
    expect(findLiteralKeys("useQuery({ queryKey: ['a'] })")).toHaveLength(1);
    expect(findLiteralKeys('useQuery({ queryKey:\n    [\n      "a",\n    ] })')).toHaveLength(1);
    for (const fn of [
      'setQueryData',
      'getQueryData',
      'setQueriesData',
      'removeQueries',
      'cancelQueries',
      'refetchQueries',
      'prefetchQuery',
    ]) {
      expect(findLiteralKeys(`qc.${fn}(['a'], x)`)).toHaveLength(1);
      expect(findLiteralKeys(`qc.${fn}(\n  ['a'], x)`)).toHaveLength(1);
    }
    expect(findLiteralKeys('qc.setQueryData(queryKeys.auth.profile(), x)')).toHaveLength(0);
    expect(findLiteralKeys('useQuery({ queryKey: queryKeys.tasks.lists() })')).toHaveLength(0);
  });

  it('scans a real population of source files', () => {
    const files = walk(SRC);
    expect(files.length).toBeGreaterThan(50);
    expect(files).not.toContain(EXEMPT_FILE);
    expect(files.some((f) => f.includes(`${sep}api${sep}generated${sep}`))).toBe(false);
  });

  it('no non-test source file spells a query key as an array literal', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      for (const hit of findLiteralKeys(readFileSync(file, 'utf8'))) {
        offenders.push(`${relative(SRC, file)}:${hit.line} (${hit.pattern})`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
