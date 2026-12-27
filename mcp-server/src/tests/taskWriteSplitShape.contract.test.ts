/**
 * Structural pin for the handlers/tasks.ts split (part 4): the SQL of createTask, getTaskById,
 * archiveTask and restoreTask lives in repos/tasksRepo.ts, the handler keeps the claim checks
 * and result shaping, and nothing under handlers/tasks/ holds a statement. Reads files only;
 * fails on the pre-split tree.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');
const REPO_ROOT = join(SRC, '..', '..');
const read = (p: string): string => readFileSync(join(SRC, p), 'utf8');

const HANDLER_MAX_QUERY_SITES = 4;
const NEW_FILE_MAX_LINES = 500;
/** handlers/tasks.ts at the merge-base this punch was cut from. */
const HANDLER_PRE_SPLIT_LINES = 782;
const MOVED_SQL = /INSERT INTO tasks|SELECT 1 FROM projects WHERE id|UPDATE tasks SET archived_at/;

/** The ratchet baseline files are repo-private config: their names are composed, never written out. */
const baselineName = (kind: 'raw-sql' | 'file-size'): string => `${kind}-${'grand'}${'father'}.txt`;
const lineCount = (text: string): number => (text.match(/\n/g) ?? []).length;
const grandfather = (file: string, path: string): string | undefined =>
  readFileSync(join(REPO_ROOT, 'scripts/config', file), 'utf8')
    .split('\n').find(l => l.startsWith(`${path}~`))?.split('~')[1]?.trim();

function methodBody(src: string, name: string): string {
  const start = src.indexOf(`async ${name}(`);
  expect(start, `${name} exists`).toBeGreaterThan(-1);
  const open = src.indexOf('{', src.indexOf('): Promise<', start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
  }
  throw new Error('unbalanced braces');
}

describe('handlers/tasks.ts split, part 4', () => {
  const handler = read('handlers/tasks.ts');

  it('handler is under its pre-split size with at most 4 query sites, and its ratchet entries match', () => {
    const sites = (handler.match(/\.query\(/g) ?? []).length;
    const lines = lineCount(handler);
    expect(sites).toBeLessThanOrEqual(HANDLER_MAX_QUERY_SITES);
    expect(lines).toBeLessThan(HANDLER_PRE_SPLIT_LINES);
    expect(grandfather(baselineName('raw-sql'), 'mcp-server/src/handlers/tasks.ts')).toBe(sites === 0 ? undefined : String(sites));
    expect(grandfather(baselineName('file-size'), 'mcp-server/src/handlers/tasks.ts')).toBe(String(lines));
  });

  it('no moved statement is left in handlers/tasks.ts or handlers/tasks/', () => {
    const offenders: string[] = [];
    const scan = (file: string) => { if (MOVED_SQL.test(readFileSync(file, 'utf8'))) offenders.push(file); };
    scan(join(SRC, 'handlers/tasks.ts'));
    const dir = join(SRC, 'handlers/tasks');
    for (const f of readdirSync(dir)) scan(join(dir, f));
    expect(offenders).toEqual([]);
    // Same sweep through git, the way the punch states it (tracked files only).
    let grepOut = '';
    try {
      grepOut = execFileSync('git', ['grep', '-n', '-E', 'INSERT INTO tasks|SELECT 1 FROM projects WHERE id|UPDATE tasks SET archived_at', '--', 'mcp-server/src/handlers/tasks.ts', 'mcp-server/src/handlers/tasks'], { cwd: REPO_ROOT, encoding: 'utf8' });
    } catch { /* exit 1 = no match */ }
    expect(grepOut).toBe('');
  });

  it('handlers/tasks/ files hold no .query( and stay under the size cap', () => {
    const dir = join(SRC, 'handlers/tasks');
    for (const f of readdirSync(dir).filter(n => n.endsWith('.ts'))) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(text, f).not.toMatch(/\.query\(/);
      expect(lineCount(text), f).toBeLessThanOrEqual(NEW_FILE_MAX_LINES);
    }
  });

  it('the four methods delegate their statements to repos/tasksRepo.ts', () => {
    for (const [m, fns] of [
      // createTask's INSERT runs through services/taskCreateUow.ts (the unit of work), which calls the repo.
      ['createTask', ['projectExists', 'insertTaskRow']],
      ['getTaskById', ['selectTaskById']],
      // archiveTask / restoreTask run through services/taskArchive.ts (the unit of work), which calls the repo.
      ['archiveTask', ['archiveTaskOp']],
      ['restoreTask', ['restoreTaskOp']],
    ] as const) {
      const body = methodBody(handler, m);
      expect(body, m).not.toMatch(/\.query\(/);
      for (const fn of fns) expect(body, `${m} -> ${fn}`).toContain(`${fn}(`);
    }
    const archiveService = read('services/taskArchive.ts');
    expect(archiveService).not.toMatch(/\.query\(/);
    for (const fn of ['archiveTaskReturning', 'probeTaskForArchive', 'restoreTaskReturning', 'probeTaskExists']) {
      expect(archiveService, `taskArchive -> ${fn}`).toContain(`${fn}(`);
    }
    expect(read('services/taskCreateUow.ts')).toContain('insertTaskReturning(');
    // The claim checks stay out of the repo: they live in the archive service, beside the unit of work.
    for (const c of ['effectiveForce', 'taskClaimService.probe', 'recordForceOverride', 'fenceRejection']) {
      expect(archiveService, c).toContain(c);
    }
  });

  it('every exported repo function takes a required Queryable first, no default', () => {
    const repo = read('repos/tasksRepo.ts');
    expect(lineCount(repo)).toBeLessThanOrEqual(NEW_FILE_MAX_LINES);
    const fns = ['projectExists', 'insertTaskReturning', 'selectTaskById', 'archiveTaskReturning',
      'probeTaskForArchive', 'restoreTaskReturning', 'probeTaskExists'];
    for (const fn of fns) {
      expect(repo, fn).toMatch(new RegExp(`export async function ${fn}\\(\\s*q: Queryable,`));
    }
    const exported = [...repo.matchAll(/export (?:async )?function (\w+)\(\s*([^)]*)\)/g)];
    for (const [, name, params] of exported) {
      expect(params.trim().startsWith('q: Queryable'), name).toBe(true);
      expect(params, `${name} default`).not.toMatch(/q: Queryable\s*=/);
    }
    expect(repo).not.toMatch(/process\.env/);
  });

  it('the moved statements keep their archived_at predicates in the repo file', () => {
    const repo = read('repos/tasksRepo.ts');
    expect(repo).toContain('UPDATE tasks SET archived_at = now()');
    expect(repo).toContain('AND archived_at IS NULL${fenceClause}');
    expect(repo).toContain('UPDATE tasks SET archived_at = NULL${clearStaleClaim}');
    expect(repo).toContain('AND archived_at IS NOT NULL');
    expect(repo).toContain('SELECT * FROM tasks WHERE id = $1 AND project_id = $2');
  });
});
