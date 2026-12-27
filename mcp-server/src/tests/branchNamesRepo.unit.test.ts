/**
 * branchNamesRepo — pins every branch_names statement to the text it had in the service before
 * the extraction (whitespace runs collapsed to one space) and the exact parameter array each
 * function sends. DB-free: a recording Queryable stands in for the pool.
 */
import { describe, test, expect } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  insertBranchName,
  markBranchNameAlias,
  selectBranchNameHolder,
  selectCurrentNameBySpine,
  selectCurrentNameInProject,
  unmarkBranchNameAlias,
} from '../repos/branchNamesRepo.js';

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

function recorder(rows: unknown[] = []) {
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
  HOLDER: 'SELECT * FROM branch_names WHERE project_id = $1 AND name = $2',
  CURRENT_IN_PROJECT:
    'SELECT name FROM branch_names WHERE project_id = $1 AND spine_id = $2 AND NOT is_alias',
  CURRENT_BY_SPINE: 'SELECT name FROM branch_names WHERE spine_id = $1 AND NOT is_alias',
  ALIAS: 'UPDATE branch_names SET is_alias = true WHERE project_id = $1 AND name = $2',
  UNALIAS: 'UPDATE branch_names SET is_alias = false WHERE project_id = $1 AND name = $2',
  INSERT:
    'INSERT INTO branch_names (project_id, name, spine_id, spine_type, is_alias) VALUES ($1, $2, $3, $4, false)',
};

describe('branchNamesRepo statements and parameters', () => {
  test('selectBranchNameHolder: lookup by (project, name), returns the first row', async () => {
    const row = { project_id: 'p', name: 'n', spine_id: 's', spine_type: 'task', is_alias: false };
    const { q, calls } = recorder([row]);
    expect(await selectBranchNameHolder(q, 'p', 'n')).toBe(row);
    expect(calls).toEqual([{ text: SQL.HOLDER, values: ['p', 'n'] }]);
  });

  test('selectBranchNameHolder: no row → undefined', async () => {
    const { q } = recorder([]);
    expect(await selectBranchNameHolder(q, 'p', 'n')).toBeUndefined();
  });

  test('selectCurrentNameInProject: (project, spine) and NOT is_alias', async () => {
    const { q, calls } = recorder([{ name: 'cur' }]);
    expect(await selectCurrentNameInProject(q, 'p', 's')).toBe('cur');
    expect(calls).toEqual([{ text: SQL.CURRENT_IN_PROJECT, values: ['p', 's'] }]);
  });

  test('selectCurrentNameBySpine: spine only and NOT is_alias', async () => {
    const { q, calls } = recorder([{ name: 'cur' }]);
    expect(await selectCurrentNameBySpine(q, 's')).toBe('cur');
    expect(calls).toEqual([{ text: SQL.CURRENT_BY_SPINE, values: ['s'] }]);
  });

  test('markBranchNameAlias: sets is_alias true for (project, name)', async () => {
    const { q, calls } = recorder();
    await markBranchNameAlias(q, 'p', 'old');
    expect(calls).toEqual([{ text: SQL.ALIAS, values: ['p', 'old'] }]);
  });

  test('unmarkBranchNameAlias: sets is_alias false for (project, name)', async () => {
    const { q, calls } = recorder();
    await unmarkBranchNameAlias(q, 'p', 'n');
    expect(calls).toEqual([{ text: SQL.UNALIAS, values: ['p', 'n'] }]);
  });

  test('insertBranchName: four parameters in order, is_alias a literal false', async () => {
    const { q, calls } = recorder();
    await insertBranchName(q, 'p', 'n', 's', 'task');
    expect(calls).toEqual([{ text: SQL.INSERT, values: ['p', 'n', 's', 'task'] }]);
  });
});
