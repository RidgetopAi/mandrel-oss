/**
 * sessionRouteReadsRepo — DB-free SQL pin. Each repo function runs on a recording Queryable; the
 * SQL text (whitespace runs collapsed) and parameters are asserted against committed literals,
 * each function must return the very rows array the handle gave, and an empty list for no rows.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  readSessionProjectRows,
  readSessionProjectAndEndRows,
  readTaskExistsRows,
} from '../repos/sessionRouteReadsRepo.js';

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

const CASES = [
  {
    name: 'readSessionProjectRows',
    fn: readSessionProjectRows,
    text: 'SELECT project_id FROM sessions WHERE id = $1',
    row: { project_id: 'P-ONE' },
  },
  {
    name: 'readSessionProjectAndEndRows',
    fn: readSessionProjectAndEndRows,
    text: 'SELECT project_id, ended_at FROM sessions WHERE id = $1',
    row: { project_id: 'P-ONE', ended_at: null },
  },
  {
    name: 'readTaskExistsRows',
    fn: readTaskExistsRows,
    text: 'SELECT 1 FROM tasks WHERE id = $1',
    row: { '?column?': 1 },
  },
];

describe('sessionRouteReadsRepo', () => {
  for (const c of CASES) {
    describe(c.name, () => {
      it('sends the one id-keyed statement with [id] and returns the very rows array', async () => {
        const rows = [c.row, { extra: true }];
        const { q, calls } = recorder(rows);
        expect(await c.fn(q, 'ID-X')).toBe(rows);
        expect(calls).toEqual([{ text: c.text, values: ['ID-X'] }]);
      });

      it('returns an empty list when no row comes back', async () => {
        const { q } = recorder([]);
        expect(await c.fn(q, 'GONE')).toEqual([]);
      });
    });
  }
});
