/**
 * carriedSpineLabelRepo — DB-free SQL pin. The repo function runs on a recording Queryable; the SQL
 * text (whitespace runs collapsed) and the parameter array are asserted against committed literals.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { readCarriedSpineLabel } from '../repos/carriedSpineLabelRepo.js';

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

describe('carriedSpineLabelRepo — readCarriedSpineLabel', () => {
  it('kind context reads context_type + content from contexts and returns the row as-is', async () => {
    const row = { kind_label: 'note', body: 'hello' };
    const { q, calls } = recorder([row]);
    expect(await readCarriedSpineLabel(q, 'context', 'CTX-ID')).toBe(row);
    expect(calls).toEqual([
      {
        text: 'SELECT context_type AS kind_label, content AS body FROM contexts WHERE id = $1 AND archived_at IS NULL',
        values: ['CTX-ID'],
      },
    ]);
  });

  it('kind task reads the title from tasks', async () => {
    const { q, calls } = recorder([{ kind_label: 'T', body: null }]);
    await readCarriedSpineLabel(q, 'task', 'TASK-ID');
    expect(calls).toEqual([
      {
        text: 'SELECT title AS kind_label, NULL AS body FROM tasks WHERE id = $1 AND archived_at IS NULL',
        values: ['TASK-ID'],
      },
    ]);
  });

  it('kind decision reads the title from technical_decisions', async () => {
    const { q, calls } = recorder([{ kind_label: 'D', body: null }]);
    await readCarriedSpineLabel(q, 'decision', 'DEC-ID');
    expect(calls).toEqual([
      {
        text: 'SELECT title AS kind_label, NULL AS body FROM technical_decisions WHERE id = $1 AND archived_at IS NULL',
        values: ['DEC-ID'],
      },
    ]);
  });

  it('returns undefined when no row comes back, for every kind', async () => {
    for (const kind of ['context', 'task', 'decision'] as const) {
      const { q } = recorder([]);
      expect(await readCarriedSpineLabel(q, kind, 'GONE')).toBeUndefined();
    }
  });
});
