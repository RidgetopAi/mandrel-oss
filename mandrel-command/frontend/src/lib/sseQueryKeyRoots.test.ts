import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SSE_ENTITY_QUERY_ROOTS, allSseQueryRoots } from './sseQueryKeyRoots';

// every root the SSE table invalidates must be a root some real query uses,
// otherwise the invalidation is a silent no-op.

const SRC = resolve(__dirname, '..');
const TEST_FILE = /\.(test|spec)\.[tj]sx?$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.[tj]sx?$/.test(name) && !TEST_FILE.test(name)) out.push(full);
  }
  return out;
}

// First string element of a literal key array, however it is spelled: an inline
// `queryKey: [...]`, a factory root (`all: [...]`), a key constant (`FOO_KEY = [...]`) or
// a key builder (`fooKey = (...) => [...]`).
const ROOT_PATTERNS = [
  /queryKey:\s*\[\s*['"]([^'"]+)['"]/g,
  /\ball:\s*\[\s*['"]([^'"]+)['"]/g,
  /\w*(?:KEY|Key)\w*\s*=\s*\[\s*['"]([^'"]+)['"]/g,
  /\w*(?:KEY|Key)\w*\s*=\s*\([^)]*\)\s*=>\s*\[\s*['"]([^'"]+)['"]/g,
];
const QUERY_HOOK = /\b(useQuery|useQueries|useInfiniteQuery)\b/;

function collectUsedQueryRoots(): Set<string> {
  const roots = new Set<string>();
  for (const file of walk(SRC)) {
    const text = readFileSync(file, 'utf8');
    if (!QUERY_HOOK.test(text)) continue;
    for (const re of ROOT_PATTERNS) {
      for (const m of text.matchAll(re)) roots.add(m[1]);
    }
  }
  return roots;
}

describe('SSE entity → query-key roots table', () => {
  const used = collectUsedQueryRoots();

  it('the scan finds the known real roots (guards against a vacuous scan)', () => {
    for (const known of ['tasks', 'contexts', 'decisions', 'projects', 'sessions', 'dashboard']) {
      expect(used.has(known)).toBe(true);
    }
  });

  it('every root in the table is a root some useQuery/useQueries/useInfiniteQuery uses', () => {
    const missing = allSseQueryRoots()
      .map((r) => r[0])
      .filter((root) => !used.has(root));
    expect(missing).toEqual([]);
  });

  it('every SSE entity maps to at least one root', () => {
    for (const entity of ['tasks', 'contexts', 'decisions', 'projects', 'sessions'] as const) {
      expect(SSE_ENTITY_QUERY_ROOTS[entity].length).toBeGreaterThan(0);
    }
  });

  it("no non-test source names the dead query keys 'dashboardStats' or 'currentProject' as a key", () => {
    const dead = /\[\s*['"](?:dashboardStats|currentProject)['"]|['"]dashboardStats['"]/;
    const offenders = walk(SRC).filter((f) => dead.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
