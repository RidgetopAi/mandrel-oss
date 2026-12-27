/**
 * spineLivenessRepo — DB-free SQL pin. The repo function runs on a recording Queryable; the SQL
 * text (whitespace runs collapsed) and parameters are asserted against committed literals, and
 * the service's spineLiveness is checked over the same recorder.
 */
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { readSpineLivenessRow } from '../repos/spineLivenessRepo.js';
import { spineLiveness } from '../services/spineResolver.js';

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

describe('spineLivenessRepo — readSpineLivenessRow', () => {
  for (const table of ['contexts', 'tasks', 'technical_decisions']) {
    it(`sends the one id-keyed SELECT against ${table}`, async () => {
      const row = { archived: false };
      const { q, calls } = recorder([row]);
      expect(await readSpineLivenessRow(q, table, 'SPINE-ID')).toBe(row);
      expect(calls).toEqual([
        {
          text: `SELECT archived_at IS NOT NULL AS archived FROM ${table} WHERE id = $1 LIMIT 1`,
          values: ['SPINE-ID'],
        },
      ]);
    });
  }

  it('returns undefined when no row comes back', async () => {
    const { q } = recorder([]);
    expect(await readSpineLivenessRow(q, 'contexts', 'GONE')).toBeUndefined();
  });
});

describe('spineLiveness (service) over the recording pool', () => {
  it('maps zero rows to exists:false, archived:false', async () => {
    const { q } = recorder([]);
    expect(await spineLiveness('X', 'context', q as unknown as Pool)).toEqual({ exists: false, archived: false });
  });

  it('maps a row {archived:true} to exists:true, archived:true', async () => {
    const { q, calls } = recorder([{ archived: true }]);
    expect(await spineLiveness('X', 'decision', q as unknown as Pool)).toEqual({ exists: true, archived: true });
    expect(calls[0].text).toContain('FROM technical_decisions WHERE');
    expect(calls[0].values).toEqual(['X']);
  });
});
