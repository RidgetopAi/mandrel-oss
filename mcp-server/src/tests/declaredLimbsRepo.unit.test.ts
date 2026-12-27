/**
 * declaredLimbsRepo — characterization of the moved statements: SQL text, interpolated table,
 * and parameter order are recorded through an injected Queryable (no database).
 */
import { describe, it, expect } from 'vitest';
import {
  persistDeclaredLimbsRow,
  persistDeclaredLimbsBatch,
  readDeclaredLimbRows,
  writeBackfillPage,
} from '../repos/declaredLimbsRepo.js';

function recorder(rowCount = 0) {
  const calls: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const q = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [], rowCount };
    },
  };
  return { q: q as any, calls };
}

describe('declaredLimbsRepo statements', () => {
  it('persistDeclaredLimbsRow writes the derived limbs, drops, id in that order', async () => {
    const { q, calls } = recorder();
    await persistDeclaredLimbsRow(q, 'task', 'id-1', ['a', 'b'], 2);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('UPDATE tasks');
    expect(calls[0].sql).toContain('declared_limbs = $1::uuid[]');
    expect(calls[0].params).toEqual([['a', 'b'], 2, 'id-1']);
  });

  it('persistDeclaredLimbsBatch targets the kind table and returns the rowCount', async () => {
    const { q, calls } = recorder(3);
    const n = await persistDeclaredLimbsBatch(q, 'decision', ['i1', 'i2', 'i3'], ['{x}', '{}', '{y}'], [0, 1, 0]);
    expect(n).toBe(3);
    expect(calls[0].sql).toContain('UPDATE technical_decisions t');
    expect(calls[0].params).toEqual([['i1', 'i2', 'i3'], ['{x}', '{}', '{y}'], [0, 1, 0]]);
  });

  it('readDeclaredLimbRows de-duplicates ids and reads the kind table unfiltered', async () => {
    const { q, calls } = recorder();
    await readDeclaredLimbRows(q, 'context', ['i1', 'i1', 'i2']);
    expect(calls[0].sql).toContain('FROM contexts WHERE id = ANY($1::uuid[])');
    expect(calls[0].sql).not.toContain('false');
    expect(calls[0].params).toEqual([['i1', 'i2']]);
  });

  it('writeBackfillPage updates the kind table and returns the rowCount', async () => {
    const { q, calls } = recorder(2);
    expect(await writeBackfillPage(q, 'context', ['i1', 'i2'], ['{}', '{}'], [0, 0])).toBe(2);
    expect(calls[0].sql).toContain('UPDATE contexts t');
  });
});
