/**
 * taskBlockersRepo — pins the blocker-required gate's two statements to the text they had in
 * the service before the extraction (whitespace runs collapsed to one space) and the exact
 * parameter array each function sends. DB-free: a recording Queryable stands in for the pool.
 * Every parameter position of the unnamed-blocker count carries a DISTINCT value, so a swap of
 * any two positions is visible.
 */
import { describe, test, expect } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { countExistingTasks, countUnnamedBlockers } from '../repos/taskBlockersRepo.js';

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

function recorder(n: number) {
  const calls: Array<{ text: string; values: unknown[] | undefined }> = [];
  const q: Queryable = {
    async query(text: any, values?: any[]) {
      calls.push({ text: collapse(String(text)), values });
      return { rows: [{ n }], rowCount: 1, command: '', oid: 0, fields: [] } as any;
    },
  };
  return { q, calls };
}

const SQL = {
  EXISTS: 'SELECT count(*)::int AS n FROM tasks WHERE id = ANY($1)',
  UNNAMED:
    "SELECT count(*)::int AS n FROM tasks WHERE id = ANY($1) AND COALESCE($2, status) = $3 AND ($4::boolean OR blocked_on IS NULL OR btrim(blocked_on) = '') AND NOT EXISTS ( SELECT 1 FROM tasks dep WHERE dep.id = ANY( CASE WHEN $5::boolean THEN $6::uuid[] ELSE tasks.dependencies END))",
};

describe('taskBlockersRepo statements and parameters', () => {
  test('countExistingTasks: the id array is the only parameter; returns the count', async () => {
    const { q, calls } = recorder(2);
    const n = await countExistingTasks(q, ['id-a', 'id-b']);
    expect(calls).toEqual([{ text: SQL.EXISTS, values: [['id-a', 'id-b']] }]);
    expect(n).toBe(2);
  });

  test('countUnnamedBlockers: six parameters in order, each position distinct', async () => {
    const { q, calls } = recorder(5);
    const n = await countUnnamedBlockers(q, {
      taskIds: ['t-1', 't-2'],
      requestedStatus: 'requested-status',
      blockedStatus: 'blocked-status',
      clearsBlockedOn: true,
      setsDeps: false,
      deps: ['dep-1'],
    });
    expect(calls).toEqual([{
      text: SQL.UNNAMED,
      values: [['t-1', 't-2'], 'requested-status', 'blocked-status', true, false, ['dep-1']],
    }]);
    expect(n).toBe(5);
  });

  test('countUnnamedBlockers: null requested status and null deps pass through as null', async () => {
    const { q, calls } = recorder(0);
    const n = await countUnnamedBlockers(q, {
      taskIds: ['t-1'], requestedStatus: null, blockedStatus: 'blocked',
      clearsBlockedOn: false, setsDeps: true, deps: null,
    });
    expect(calls[0].values).toEqual([['t-1'], null, 'blocked', false, true, null]);
    expect(n).toBe(0);
  });
});
