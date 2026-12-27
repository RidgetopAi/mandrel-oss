/**
 * tagSpellingRepo — pins the write-time tag spelling check's two statements to the text they
 * had in the service before the extraction (whitespace runs collapsed to one space) and the
 * exact parameter array each function sends. DB-free: a recording Queryable stands in for the
 * pool. The spellings count is pinned whole, so dropping ONE arm's `archived_at IS NULL`
 * (which the per-literal archived-predicate sweep would not catch) is visible here.
 */
import { describe, test, expect } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { countProjectTagSpellings, readTaskProjectId } from '../repos/tagSpellingRepo.js';

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

function recorder(rows: unknown[]) {
  const calls: Array<{ text: string; values: unknown[] | undefined }> = [];
  const q: Queryable = {
    async query(text: any, values?: any[]) {
      calls.push({ text: collapse(String(text)), values });
      return { rows, rowCount: rows.length, command: '', oid: 0, fields: [] } as any;
    },
  };
  return { q, calls };
}

const SQL = {
  SPELLINGS:
    'SELECT tag, count(*)::int AS count FROM ( SELECT unnest(tags) AS tag FROM tasks WHERE project_id = $1 AND archived_at IS NULL UNION ALL SELECT unnest(tags) AS tag FROM technical_decisions WHERE project_id = $1 AND archived_at IS NULL ) t GROUP BY tag',
  PROJECT_ID: 'SELECT project_id::text AS project_id FROM tasks WHERE id = $1',
};

describe('tagSpellingRepo statements and parameters', () => {
  test('countProjectTagSpellings: pinned SQL, [projectId], rows projected to exactly { tag, count }', async () => {
    const { q, calls } = recorder([
      { tag: 'needs-x', count: 3, extra: 'leak' },
      { tag: 'needs:x', count: 1 },
    ]);
    const out = await countProjectTagSpellings(q, 'proj-1');
    expect(calls).toEqual([{ text: SQL.SPELLINGS, values: ['proj-1'] }]);
    expect(out).toEqual([{ tag: 'needs-x', count: 3 }, { tag: 'needs:x', count: 1 }]);
    expect(Object.keys(out[0]).sort()).toEqual(['count', 'tag']);
  });

  test('readTaskProjectId: pinned SQL, [taskId], returns the project id', async () => {
    const { q, calls } = recorder([{ project_id: 'proj-9' }]);
    const out = await readTaskProjectId(q, 'task-1');
    expect(calls).toEqual([{ text: SQL.PROJECT_ID, values: ['task-1'] }]);
    expect(out).toBe('proj-9');
  });

  test('readTaskProjectId: a missing task is undefined', async () => {
    const { q } = recorder([]);
    expect(await readTaskProjectId(q, 'nope')).toBeUndefined();
  });
});
