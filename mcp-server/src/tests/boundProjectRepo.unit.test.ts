/**
 * boundProjectRepo — DB-free SQL pin. The repo function runs on a recording Queryable; the SQL
 * text (whitespace runs collapsed) and the parameter array are asserted against committed literals.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { readBoundProject } from '../repos/boundProjectRepo.js';

interface Recorded { text: string; values: unknown[] | undefined }

function recorder(rows: unknown[]): { q: Queryable; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const q = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text: String(text).replace(/\s+/g, ' ').trim(), values });
      return { rows, rowCount: rows.length };
    },
  } as unknown as Queryable;
  return { q, calls };
}

describe('boundProjectRepo — readBoundProject', () => {
  it("sends the id-keyed SELECT for field 'id' and returns the first row", async () => {
    const row = { id: 'P-ID', name: 'proj' };
    const { q, calls } = recorder([row, { id: 'X', name: 'y' }]);
    expect(await readBoundProject(q, 'id', 'P-ID')).toBe(row);
    expect(calls).toEqual([
      { text: 'SELECT id, name FROM projects WHERE id = $1 LIMIT 1', values: ['P-ID'] },
    ]);
  });

  it("sends the name-keyed SELECT for field 'name'", async () => {
    const { q, calls } = recorder([{ id: 'P-ID', name: 'proj' }]);
    await readBoundProject(q, 'name', 'proj');
    expect(calls).toEqual([
      { text: 'SELECT id, name FROM projects WHERE name = $1 LIMIT 1', values: ['proj'] },
    ]);
  });

  it('returns undefined on zero rows', async () => {
    const { q } = recorder([]);
    expect(await readBoundProject(q, 'name', 'gone')).toBeUndefined();
  });
});
