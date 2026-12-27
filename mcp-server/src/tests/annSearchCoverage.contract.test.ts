/**
 * W1.7b — every file whose SQL holds a pgvector distance operator either
 * runs through `withAnnSearchTransaction` or is NAMED, with a reason, in
 * `config/annExemptions.ts`. Goes RED naming the file that does neither (and any stale or
 * reasonless exemption). Pure source scan: no database.
 */
import { describe, test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANN_EXEMPTIONS, type AnnExemption } from '../config/annExemptions.js';

const MCP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** pgvector distance operators: cosine, L2, negative inner product. */
export const DISTANCE_OPERATOR = /<=>|<->|<#>/;
/** An import of the helper module, whatever the relative prefix. */
export const HELPER_IMPORT = /from\s+['"][^'"]*infra\/db\/annSearch(\.js)?['"]/;

const isTestPath = (f: string): boolean => /(^|\/)(tests|__tests__)\//.test(f) || /\.(test|spec)\.ts$/.test(f) || /\.d\.ts$/.test(f);

/** Tracked non-test *.ts under src/, relative to mcp-server/. */
function trackedSourceFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '--', 'src'], { cwd: MCP_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out
    .split('\0')
    .filter((f) => f.endsWith('.ts') && !isTestPath(f));
}

/** Pure: the verdicts for a set of files. Exported shape lets the control cases drive it with synthetic input. */
export function auditAnnCoverage(
  files: readonly string[],
  read: (f: string) => string,
  exemptions: readonly AnnExemption[]
): { uncovered: string[]; staleExemptions: string[]; reasonless: string[] } {
  const exempt = new Map(exemptions.map((e) => [e.file, e]));
  const uncovered: string[] = [];
  const holders = new Set<string>();
  const importers = new Set<string>();
  for (const f of files) {
    const text = read(f);
    const holds = DISTANCE_OPERATOR.test(text);
    const imports = HELPER_IMPORT.test(text);
    if (holds) holders.add(f);
    if (imports) importers.add(f);
    if (holds && !imports && !exempt.has(f)) uncovered.push(f);
  }
  const known = new Set(files);
  const staleExemptions = exemptions
    .filter((e) => !known.has(e.file) || !holders.has(e.file) || importers.has(e.file))
    .map((e) => e.file);
  const reasonless = exemptions.filter((e) => e.reason.trim().length < 20).map((e) => e.file);
  return { uncovered, staleExemptions, reasonless };
}

describe('ANN helper coverage (scan of tracked non-test src)', () => {
  const files = trackedSourceFiles();
  const read = (f: string): string => readFileSync(path.join(MCP_ROOT, f), 'utf8');

  test('control: the scan sees real source and the real holders of a distance operator', () => {
    expect(files.length).toBeGreaterThan(100);
    const holders = files.filter((f) => DISTANCE_OPERATOR.test(read(f)));
    expect(holders.length).toBeGreaterThan(0);
  });

  test('every file holding a distance operator imports the helper or is a named exemption', () => {
    const { uncovered } = auditAnnCoverage(files, read, ANN_EXEMPTIONS);
    expect(uncovered, `these files hold a pgvector distance operator but neither import infra/db/annSearch nor appear in config/annExemptions.ts: ${uncovered.join(', ')}`).toEqual([]);
  });

  test('no exemption is stale (file gone / holds no operator / now imports the helper) or reasonless', () => {
    const { staleExemptions, reasonless } = auditAnnCoverage(files, read, ANN_EXEMPTIONS);
    expect(staleExemptions).toEqual([]);
    expect(reasonless).toEqual([]);
  });

  test('exemption list has no duplicates', () => {
    const names = ANN_EXEMPTIONS.map((e) => e.file);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('the audit itself goes RED on the right file (synthetic controls)', () => {
  const sources: Record<string, string> = {
    'src/a/viaHelper.ts': "import { withAnnSearchTransaction } from '../infra/db/annSearch.js';\nconst q = 'ORDER BY e <=> $1';",
    'src/a/exempt.ts': "const q = 'e <-> $1';",
    'src/a/bypass.ts': "const q = 'ORDER BY e <#> $1';",
    'src/a/plain.ts': 'export const x = 1;',
  };
  const read = (f: string): string => sources[f];
  const files = Object.keys(sources);
  const exempt: AnnExemption[] = [{ file: 'src/a/exempt.ts', reason: 'a long enough reason to be accepted here' }];

  test('names the bypassing file, and only it', () => {
    expect(auditAnnCoverage(files, read, exempt).uncovered).toEqual(['src/a/bypass.ts']);
  });

  test('GREEN when the bypass is exempted or routed through the helper', () => {
    expect(auditAnnCoverage(files, read, [...exempt, { file: 'src/a/bypass.ts', reason: 'a long enough reason to be accepted here' }]).uncovered).toEqual([]);
    const fixed: Record<string, string> = { ...sources, 'src/a/bypass.ts': "import { withAnnSearchTransaction } from '../../infra/db/annSearch';\n'e <#> $1'" };
    expect(auditAnnCoverage(files, (f) => fixed[f], exempt).uncovered).toEqual([]);
  });

  test('flags stale and reasonless exemptions', () => {
    const r = auditAnnCoverage(files, read, [
      { file: 'src/a/plain.ts', reason: 'a long enough reason to be accepted here' },
      { file: 'src/a/viaHelper.ts', reason: 'a long enough reason to be accepted here' },
      { file: 'src/a/gone.ts', reason: 'a long enough reason to be accepted here' },
      { file: 'src/a/exempt.ts', reason: 'x' },
    ]);
    expect(r.staleExemptions.sort()).toEqual(['src/a/gone.ts', 'src/a/plain.ts', 'src/a/viaHelper.ts']);
    expect(r.reasonless).toEqual(['src/a/exempt.ts']);
  });
});
