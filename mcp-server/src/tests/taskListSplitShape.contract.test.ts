/**
 * Structural pin for the handlers/tasks.ts split (part 3): the task_list read path
 * (filter builder, list, count) and the progress summary are thin delegates in the handler,
 * their SQL lives in repos/taskListRepo.ts and repos/taskProgressRepo.ts, and the new
 * handlers/tasks/ modules hold no SQL. Reads files only; fails on the pre-split tree.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(SRC, p), 'utf8');

const HANDLER_MAX_QUERY_SITES = 13;
const HANDLER_MAX_LINES = 1150;
const DELEGATE_MAX_BODY_LINES = 15;
const NEW_FILE_MAX_LINES = 500;

function methodBody(src: string, name: string): string[] {
  const start = src.indexOf(`async ${name}(`);
  expect(start, `${name} exists`).toBeGreaterThan(-1);
  const open = src.indexOf('{', src.indexOf('): Promise<', start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) {
      return src.slice(open + 1, i).split('\n').filter(l => l.trim() !== '');
    }
  }
  throw new Error('unbalanced braces');
}

describe('handlers/tasks.ts split, part 3', () => {
  const handler = read('handlers/tasks.ts');

  it('handler stays under its size and raw-SQL caps', () => {
    const sites = (handler.match(/\.query\(/g) ?? []).length;
    const lines = (handler.match(/\n/g) ?? []).length;
    expect(sites).toBeLessThanOrEqual(HANDLER_MAX_QUERY_SITES);
    expect(lines).toBeLessThanOrEqual(HANDLER_MAX_LINES);
  });

  it('listTasks, countTasks and getTaskProgressSummary bodies are short delegates', () => {
    for (const m of ['listTasks', 'countTasks', 'getTaskProgressSummary']) {
      expect(methodBody(handler, m).length, m).toBeLessThanOrEqual(DELEGATE_MAX_BODY_LINES);
    }
  });

  it('no moved statement or builder is left in the handlers directory', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/SELECT COUNT\(\*\)::int AS total FROM tasks|WITH task_groups AS|private buildTaskFilter/.test(readFileSync(full, 'utf8'))) offenders.push(full);
      }
    };
    walk(join(SRC, 'handlers'));
    expect(offenders).toEqual([]);
  });

  it('new handlers/tasks/ files hold no .query( and stay under the size cap', () => {
    const dir = join(SRC, 'handlers/tasks');
    for (const f of ['listTasks.ts', 'progressSummary.ts', 'mapTask.ts']) {
      expect(readdirSync(dir)).toContain(f);
    }
    for (const f of readdirSync(dir).filter(n => n.endsWith('.ts'))) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(text, f).not.toMatch(/\.query\(/);
      expect(text.split('\n').length, f).toBeLessThanOrEqual(NEW_FILE_MAX_LINES);
    }
  });

  it('repo functions that run a statement take a required Queryable first, no default', () => {
    for (const [file, fns] of [
      ['repos/taskListRepo.ts', ['selectTaskRows', 'countTaskRows']],
      ['repos/taskProgressRepo.ts', ['selectProgressRows', 'selectOverallTotals']],
    ] as const) {
      const repo = read(file);
      expect(repo.split('\n').length, file).toBeLessThanOrEqual(NEW_FILE_MAX_LINES);
      for (const fn of fns) {
        expect(repo, `${file} ${fn}`).toMatch(new RegExp(`export async function ${fn}\\(\\s*q: Queryable,`));
      }
      // Any exported function containing a statement must be one of the Queryable-first ones.
      const exported = [...repo.matchAll(/export (?:async )?function (\w+)\(([^)]*)\)/g)];
      for (const [, name, params] of exported) {
        if (name === 'buildTaskFilter') continue; // pure: builds text, runs nothing
        expect(params.trim().startsWith('q: Queryable'), `${file} ${name}`).toBe(true);
        expect(params, `${file} ${name} default`).not.toMatch(/q: Queryable\s*=/);
      }
    }
  });

  it('the archived predicate sits in the same file as the statements that use its clause', () => {
    const repo = read('repos/taskListRepo.ts');
    expect(repo).toContain('archived_at IS NULL');
    expect(repo).toContain('SELECT COUNT(*)::int AS total FROM tasks ${clause}');
    expect(repo).toContain('SOFT-DELETE-VIA: clause');
  });
});
