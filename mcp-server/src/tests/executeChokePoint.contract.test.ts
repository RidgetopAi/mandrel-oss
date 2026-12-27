/**
 * routeExecutor has ONE non-test caller: routes/execute.ts.
 *
 * POPULATION: every `.ts` file under mcp-server/src that is NOT a test — i.e. not under a
 * `tests/` directory and not named `*.test.ts` / `*.typeProbe.ts`. Test files are out of scope
 * by design (they call routeExecutor directly, with or without a context).
 *
 * RULE: in that population a CALL EXPRESSION whose callee is `routeExecutor` (bare, or as
 * the property of any object, e.g. `idx.routeExecutor(...)`) may appear only in routes/execute.ts.
 * Collected with the TypeScript compiler API, so a mention in a comment or a string is not a
 * call and the declaration in routes/index.ts is not an invocation.
 *
 * Passing a reference (`new HealthServer(routeExecutor)`) is not a call and is not flagged here;
 * the callers that matter all invoke it.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(__dirname, '..');
const EXECUTE_MODULE = ['routes', 'execute.ts'].join(sep);
const CALLEE = 'routeExecutor';

function isNonTest(rel: string): boolean {
  const parts = rel.split(sep);
  return rel.endsWith('.ts') && !rel.endsWith('.d.ts') && !parts.includes('tests') && !/\.(test|typeProbe)\.ts$/.test(rel);
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** Lines (1-based) of every call expression whose callee is routeExecutor in `source`. */
export function routeExecutorCalls(fileName: string, source: string): number[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const lines: number[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      if (name === CALLEE) lines.push(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return lines;
}

const population = walk(SRC_ROOT).map((f) => relative(SRC_ROOT, f)).filter(isNonTest);

describe('routeExecutor is called only inside execute()', () => {
  it('scans a real population (the guard is not vacuous)', () => {
    expect(population.length).toBeGreaterThan(100);
    expect(population).toContain(EXECUTE_MODULE);
  });

  it('execute\'s own module does call it (the one allowed site)', () => {
    expect(routeExecutorCalls(EXECUTE_MODULE, readFileSync(join(SRC_ROOT, EXECUTE_MODULE), 'utf8')).length).toBeGreaterThan(0);
  });

  it('no other non-test file under mcp-server/src calls routeExecutor', () => {
    const offenders = population
      .filter((rel) => rel !== EXECUTE_MODULE)
      .flatMap((rel) => routeExecutorCalls(rel, readFileSync(join(SRC_ROOT, rel), 'utf8')).map((line) => `${rel}:${line}`));
    expect(offenders).toEqual([]);
  });

  it('the detector flags a bare call and a member call, and ignores comments, strings and declarations', () => {
    const src = [
      "// routeExecutor('x', {})",
      "const s = \"routeExecutor('x')\";",
      'export async function routeExecutor(a: string) { return a; }',
      "routeExecutor('a', {});",
      "idx.routeExecutor('b', {});",
    ].join('\n');
    expect(routeExecutorCalls('probe.ts', src)).toEqual([4, 5]);
  });
});
