/** artifactRecordRepo — DB-free pins of the exact SQL text and parameters. */
import { describe, it, expect } from 'vitest';
import { findArtifactRecordRows } from '../repos/artifactRecordRepo.js';

function recorder(rows: unknown[] = []) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    q: {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows };
      },
    } as any,
  };
}

describe('findArtifactRecordRows', () => {
  it.each(['contexts', 'tasks', 'technical_decisions'])(
    'full id with a project id on %s',
    async (table) => {
      const r = recorder([{ id: 'x', metadata: {} }]);
      const rows = await findArtifactRecordRows(r.q, table, true, 'full-id-x', 'proj-1');
      expect(r.calls).toEqual([
        {
          sql: `SELECT id, metadata FROM ${table} WHERE id = $1 AND project_id = $2 LIMIT 5`,
          params: ['full-id-x', 'proj-1'],
        },
      ]);
      expect(rows).toEqual([{ id: 'x', metadata: {} }]);
    },
  );

  it('short id with no project id', async () => {
    const r = recorder();
    await findArtifactRecordRows(r.q, 'contexts', false, 'abc');
    expect(r.calls).toEqual([
      {
        sql: "SELECT id, metadata FROM contexts WHERE replace(id::text, '-', '') LIKE $1 || '%' LIMIT 5",
        params: ['abc'],
      },
    ]);
  });
});
