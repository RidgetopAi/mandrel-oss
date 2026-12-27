/**
 * Structural pin for the handlers/tasks.ts split (part 2): bulkUpdateTasks is a thin delegate,
 * the bulk data statements live in repos/tasksRepo.ts, the Task type lives in types/, and the
 * serializer no longer reaches up into the handler layer. Fails on the pre-split tree.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(SRC, p), 'utf8');

const HANDLER_MAX_QUERY_SITES = 17;
const HANDLER_MAX_LINES = 1600;
const DELEGATE_MAX_BODY_LINES = 15;
const NEW_FILE_MAX_LINES = 500;

function methodBody(src: string, name: string): string[] {
  const start = src.indexOf(`async ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const open = src.indexOf('{', src.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) {
      return src.slice(open + 1, i).split('\n').filter(l => l.trim() !== '');
    }
  }
  throw new Error('unbalanced braces');
}

describe('handlers/tasks.ts split, part 2', () => {
  const handler = read('handlers/tasks.ts');

  it('handler stays under its size and raw-SQL caps', () => {
    expect(handler.split('\n').length).toBeLessThanOrEqual(HANDLER_MAX_LINES);
    expect((handler.match(/\.query\(/g) ?? []).length).toBeLessThanOrEqual(HANDLER_MAX_QUERY_SITES);
  });

  it('bulkUpdateTasks body is a short delegate', () => {
    expect(methodBody(handler, 'bulkUpdateTasks').length).toBeLessThanOrEqual(DELEGATE_MAX_BODY_LINES);
  });

  it('bulk data statements live in the repo', () => {
    const repo = read('repos/tasksRepo.ts');
    for (const fn of ['findExistingTaskIds', 'findTaskIdsOutsideProject', 'findLiveClaimedTaskIds', 'bulkUpdateTasksReturning']) {
      expect(repo).toContain(`export async function ${fn}(`);
    }
  });

  it('new handlers/tasks/ files hold no .query( and stay under the size cap', () => {
    const dir = join(SRC, 'handlers/tasks');
    for (const f of readdirSync(dir).filter(n => n.endsWith('.ts'))) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(text, f).not.toMatch(/\.query\(/);
      expect(text.split('\n').length, f).toBeLessThanOrEqual(NEW_FILE_MAX_LINES);
    }
  });

  it('Task type lives in types/task.ts, re-exported by the handler, imported by the serializer from types/', () => {
    expect(read('types/task.ts')).toMatch(/export interface Task\b/);
    expect(handler).not.toMatch(/^export interface Task\b/m);
    expect(handler).toContain("export type { Task } from '../types/task.js'");
    const ser = read('services/serializers/taskSerializer.ts');
    expect(ser).toContain("from '../../types/task.js'");
    expect(ser).not.toMatch(/from '\.\.\/\.\.\/handlers\//);
  });
});
