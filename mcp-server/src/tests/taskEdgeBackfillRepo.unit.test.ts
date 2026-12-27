/**
 * taskEdgeBackfillRepo — pins the four table statements to the text they had in the service
 * before the extraction (whitespace runs collapsed to one space) and the exact parameter array
 * for every optional-filter combination. DB-free: a recording Queryable stands in for the pool.
 * Every parameter position carries a DISTINCT value, so a swap of any two is visible.
 *
 * The fetch's WHERE wraps its tags arm and its dependencies arm in ONE pair of parentheses,
 * `((tags …) OR (dependencies …)) AND project_id = $n`, so the project filter scopes both arms.
 */
import { describe, test, expect } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  fetchBackfillTasks,
  countLinksByEdgeType,
  countUndoableLinks,
  deleteBackfillLinks,
  withRolledBackTransaction,
} from '../repos/taskEdgeBackfillRepo.js';

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

function recorder(result: { rows: any[]; rowCount?: number | null }) {
  const calls: Array<{ text: string; values: unknown[] | undefined }> = [];
  const q: Queryable = {
    async query(text: any, values?: any[]) {
      calls.push({ text: collapse(String(text)), values });
      return { rows: result.rows, rowCount: result.rowCount ?? null, command: '', oid: 0, fields: [] } as any;
    },
  };
  return { q, calls };
}

const FETCH_BASE =
  'SELECT id::text AS id, project_id::text AS project_id, tags, dependencies FROM tasks WHERE ((tags IS NOT NULL AND array_length(tags, 1) > 0) OR (dependencies IS NOT NULL AND array_length(dependencies, 1) > 0))';
const ORDER = ' ORDER BY created_at ASC';
const STAMPS = ['stamp-a', 'stamp-b'];
const PROJECT = 'project-x';

describe('taskEdgeBackfillRepo.fetchBackfillTasks', () => {
  test('no options: no filter, no limit, empty params', async () => {
    const { q, calls } = recorder({ rows: [{ id: 't1' }] });
    const rows = await fetchBackfillTasks(q, {});
    expect(calls).toEqual([{ text: FETCH_BASE + ORDER, values: [] }]);
    expect(rows).toEqual([{ id: 't1' }]);
  });

  test('project and limit: project is $1, limit is $2', async () => {
    const { q, calls } = recorder({ rows: [] });
    await fetchBackfillTasks(q, { projectId: PROJECT, limit: 77 });
    expect(calls).toEqual([
      { text: FETCH_BASE + ' AND project_id = $1' + ORDER + ' LIMIT $2', values: [PROJECT, 77] },
    ]);
  });

  test('limit only: the limit placeholder is $1', async () => {
    const { q, calls } = recorder({ rows: [] });
    await fetchBackfillTasks(q, { limit: 41 });
    expect(calls).toEqual([{ text: FETCH_BASE + ORDER + ' LIMIT $1', values: [41] }]);
  });

  test('zero limit adds no LIMIT', async () => {
    const { q, calls } = recorder({ rows: [] });
    await fetchBackfillTasks(q, { limit: 0 });
    expect(calls).toEqual([{ text: FETCH_BASE + ORDER, values: [] }]);
  });
});

describe('taskEdgeBackfillRepo.countLinksByEdgeType', () => {
  const rows = [
    { edge_type: 'depends_on', c: 3 },
    { edge_type: 'decided_by', c: 5 },
  ];
  const BASE = 'SELECT edge_type, count(*)::int AS c FROM links WHERE created_by = ANY($1)';

  test('without a project', async () => {
    const { q, calls } = recorder({ rows });
    const out = await countLinksByEdgeType(q, STAMPS);
    expect(calls).toEqual([{ text: BASE + ' GROUP BY edge_type', values: [STAMPS] }]);
    expect(out).toEqual({ depends_on: 3, decided_by: 5 });
  });

  test('with a project: project is $2', async () => {
    const { q, calls } = recorder({ rows });
    const out = await countLinksByEdgeType(q, STAMPS, PROJECT);
    expect(calls).toEqual([
      { text: BASE + ' AND project_id = $2 GROUP BY edge_type', values: [STAMPS, PROJECT] },
    ]);
    expect(out).toEqual({ depends_on: 3, decided_by: 5 });
  });
});

describe('taskEdgeBackfillRepo undo statements', () => {
  test('countUndoableLinks without a project returns the count', async () => {
    const { q, calls } = recorder({ rows: [{ c: 9 }] });
    const n = await countUndoableLinks(q, STAMPS);
    expect(calls).toEqual([
      { text: 'SELECT count(*)::int AS c FROM links WHERE created_by = ANY($1)', values: [STAMPS] },
    ]);
    expect(n).toBe(9);
  });

  test('countUndoableLinks with a project', async () => {
    const { q, calls } = recorder({ rows: [{ c: 4 }] });
    const n = await countUndoableLinks(q, STAMPS, PROJECT);
    expect(calls).toEqual([
      {
        text: 'SELECT count(*)::int AS c FROM links WHERE created_by = ANY($1) AND project_id = $2',
        values: [STAMPS, PROJECT],
      },
    ]);
    expect(n).toBe(4);
  });

  test('deleteBackfillLinks with a project returns rowCount', async () => {
    const { q, calls } = recorder({ rows: [{ id: 'a' }], rowCount: 6 });
    const n = await deleteBackfillLinks(q, STAMPS, PROJECT);
    expect(calls).toEqual([
      {
        text: 'DELETE FROM links WHERE created_by = ANY($1) AND project_id = $2 RETURNING id',
        values: [STAMPS, PROJECT],
      },
    ]);
    expect(n).toBe(6);
  });

  test('deleteBackfillLinks falls back to the returned row count when rowCount is null', async () => {
    const { q, calls } = recorder({ rows: [{ id: 'a' }, { id: 'b' }], rowCount: null });
    const n = await deleteBackfillLinks(q, STAMPS);
    expect(calls).toEqual([
      { text: 'DELETE FROM links WHERE created_by = ANY($1) RETURNING id', values: [STAMPS] },
    ]);
    expect(n).toBe(2);
  });
});

describe('taskEdgeBackfillRepo.withRolledBackTransaction', () => {
  function fakePool(throwOn?: string) {
    const statements: string[] = [];
    let connects = 0;
    let releases = 0;
    const client: any = {
      async query(text: string) {
        statements.push(text);
        if (text === throwOn) throw new Error(`boom:${text}`);
        return { rows: [], rowCount: 0 };
      },
      release() {
        releases += 1;
      },
    };
    const pool = {
      async connect() {
        connects += 1;
        return client;
      },
    };
    return { pool, client, statements, counts: () => ({ connects, releases }) };
  }

  test('success: BEGIN, the work, ROLLBACK on the work\'s client; returns its value; one connect, one release', async () => {
    const f = fakePool();
    let received: unknown;
    const value = await withRolledBackTransaction(f.pool, async (c) => {
      received = c;
      await c.query('WORK');
      return { answer: 42 };
    });
    expect(value).toEqual({ answer: 42 });
    expect(received).toBe(f.client);
    expect(f.statements).toEqual(['BEGIN', 'WORK', 'ROLLBACK']);
    expect(f.counts()).toEqual({ connects: 1, releases: 1 });
  });

  test('the work throwing: rejects with that very error, still rolls back, one release', async () => {
    const f = fakePool();
    const err = new Error('work failed');
    await expect(
      withRolledBackTransaction(f.pool, async () => {
        throw err;
      })
    ).rejects.toBe(err);
    expect(f.statements).toEqual(['BEGIN', 'ROLLBACK']);
    expect(f.counts()).toEqual({ connects: 1, releases: 1 });
  });

  test('ROLLBACK throwing is swallowed: the value is still returned, one release', async () => {
    const f = fakePool('ROLLBACK');
    const value = await withRolledBackTransaction(f.pool, async (c) => {
      await c.query('WORK');
      return 'ok';
    });
    expect(value).toBe('ok');
    expect(f.statements).toEqual(['BEGIN', 'WORK', 'ROLLBACK']);
    expect(f.counts()).toEqual({ connects: 1, releases: 1 });
  });

  test('BEGIN throwing: rejects with the BEGIN error, the work never runs, one release', async () => {
    const f = fakePool('BEGIN');
    let ran = false;
    await expect(
      withRolledBackTransaction(f.pool, async () => {
        ran = true;
        return 1;
      })
    ).rejects.toThrow('boom:BEGIN');
    expect(ran).toBe(false);
    expect(f.counts()).toEqual({ connects: 1, releases: 1 });
  });
});
