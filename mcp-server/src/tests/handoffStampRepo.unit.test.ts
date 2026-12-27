/**
 * handoffStampRepo — DB-free SQL pin. The repo function runs on a recording Queryable; the SQL
 * text (whitespace runs collapsed) and the parameter array are asserted against committed literals.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { readTaskStampRow } from '../repos/handoffStampRepo.js';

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

describe('handoffStampRepo — readTaskStampRow', () => {
  it('sends the one id-keyed SELECT and returns the present row as-is', async () => {
    const row = { status: 'in_progress', archived_at: null };
    const { q, calls } = recorder([row]);
    expect(await readTaskStampRow(q, 'TASK-ID')).toBe(row);
    expect(calls).toEqual([
      { text: 'SELECT status, archived_at FROM tasks WHERE id = $1', values: ['TASK-ID'] },
    ]);
  });

  it('returns undefined when no row comes back', async () => {
    const { q } = recorder([]);
    expect(await readTaskStampRow(q, 'GONE')).toBeUndefined();
  });
});
