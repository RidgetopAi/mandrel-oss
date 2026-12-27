/**
 * Single-writer ban: repos/supersessionRepo.ts is the only place that writes a decision's
 * superseded_by, superseded_date, or status 'superseded'.
 *
 * POPULATION: every non-test .ts file under mcp-server/src and mandrel-command/backend/src
 * (not .d.ts, not *.test.ts / *.spec.ts, not under tests/, __tests__/ or node_modules/). In
 * each, the TypeScript parser yields every string literal, no-substitution template literal
 * and template expression (its text with `${...}` holes replaced by `?`). A literal is
 * SQL-SHAPED when it matches `UPDATE <table> SET` or `INSERT INTO` (any case, any whitespace).
 * A SQL-shaped literal outside mcp-server/src/repos/supersessionRepo.ts is a violation when it
 * assigns superseded_by or superseded_date (`superseded_by =`, or named in an INSERT column list), or contains an unqualified
 * `status = 'superseded'` (not preceded by an identifier or dot, so `x.status = ...` and
 * `outcome_status = ...` do not count).
 *
 * BLIND SPOTS: SQL built by concatenating separate literals (each piece is judged alone, so a
 * `UPDATE t SET` in one piece and `superseded_by = $1` in another is missed); SQL held in .sql
 * files, shell scripts, migrations or .js/.tsx files; a column named through a variable; comments
 * and error prose (deliberately ignored, they are not literals of SQL shape); other repos'
 * code; and a write that is not SQL (an ORM call). Test files are excluded by design.
 */
import { describe, test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const ROOTS = ['mcp-server/src', 'mandrel-command/backend/src'];
const ALLOWED_WRITER = 'mcp-server/src/repos/supersessionRepo.ts';
const SKIP_DIRS = new Set(['node_modules', 'tests', '__tests__', 'dist']);

const SQL_SHAPE = /\b(?:UPDATE\s+[\w."]+\s+SET|INSERT\s+INTO)\b/i;
const ASSIGNS_POINTER = /\bsuperseded_(?:by|date)\s*=|INSERT\s+INTO\s+[\w."]+\s*\([^)]*\bsuperseded_(?:by|date)\b/i;
const UNQUALIFIED_STATUS = /(?<![\w.])status\s*=\s*'superseded'/i;

function listSources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) listSources(path.join(dir, e.name), out);
    } else if (/\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name)) {
      out.push(path.join(dir, e.name));
    }
  }
  return out;
}

function literalsOf(file: string): Array<{ text: string; line: number }> {
  const src = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const found: Array<{ text: string; line: number }> = [];
  const add = (node: ts.Node, text: string) =>
    found.push({ text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) add(n, n.text);
    else if (ts.isTemplateExpression(n)) {
      add(n, n.head.text + n.templateSpans.map((s) => '?' + s.literal.text).join(''));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

const isSqlShaped = (t: string) => SQL_SHAPE.test(t);
const violates = (t: string) => ASSIGNS_POINTER.test(t) || UNQUALIFIED_STATUS.test(t);

describe('supersession single writer', () => {
  const files = ROOTS.flatMap((r) => listSources(path.join(REPO_ROOT, r)));
  const rel = (f: string) => path.relative(REPO_ROOT, f).split(path.sep).join('/');

  test('the scan sees both source trees and supersessionRepo.ts\'s own UPDATE', () => {
    const rels = files.map(rel);
    expect(rels.some((f) => f.startsWith('mcp-server/src/'))).toBe(true);
    expect(rels.some((f) => f.startsWith('mandrel-command/backend/src/'))).toBe(true);
    expect(rels).toContain(ALLOWED_WRITER);
    const own = literalsOf(path.join(REPO_ROOT, ALLOWED_WRITER)).filter(
      (l) => isSqlShaped(l.text) && /UPDATE\s+technical_decisions/i.test(l.text) && violates(l.text),
    );
    expect(own.length).toBeGreaterThanOrEqual(1);
  });

  test('no SQL literal outside repos/supersessionRepo.ts writes superseded_by, superseded_date or status \'superseded\'', () => {
    const offenders: string[] = [];
    for (const f of files) {
      if (rel(f) === ALLOWED_WRITER) continue;
      for (const l of literalsOf(f)) {
        if (isSqlShaped(l.text) && violates(l.text)) {
          offenders.push(`${rel(f)}:${l.line}: ${l.text.replace(/\s+/g, ' ').slice(0, 120)}`);
        }
      }
    }
    expect(offenders, `route the write through repos/supersessionRepo.ts:\n${offenders.join('\n')}`).toEqual([]);
  });
});
