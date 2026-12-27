/**
 * projectCoverageRepo — DB-free SQL pin. The repo functions run on a recording Queryable; the SQL
 * text (whitespace runs collapsed) and parameters are asserted against committed literals, and
 * the service's buildProjectCoverage is checked over the same recorder.
 */
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { listProjectRecordRows, readCoverageEdgeRows } from '../repos/projectCoverageRepo.js';
import { buildProjectCoverage } from '../services/projectCoverage.js';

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

describe('projectCoverageRepo — listProjectRecordRows', () => {
  for (const [table, col] of [
    ['contexts', 'created_at'],
    ['tasks', 'created_at'],
    ['technical_decisions', 'decision_date'],
  ]) {
    it(`sends the project-keyed listing against ${table}`, async () => {
      const row = { id: 'A', recency: null, session_id: null };
      const { q, calls } = recorder([row]);
      expect(await listProjectRecordRows(q, table, col, 'P')).toEqual([row]);
      expect(calls).toEqual([
        {
          text: `SELECT id::text AS id, ${col} AS recency, session_id::text AS session_id FROM ${table} WHERE project_id = $1`,
          values: ['P'],
        },
      ]);
    });
  }
});

describe('projectCoverageRepo — readCoverageEdgeRows', () => {
  it('sends the one link_provenance edge read', async () => {
    const row = { from_id: 'A', to_id: 'B', edge_type: 'x', provenance_class: 'declared' };
    const { q, calls } = recorder([row]);
    expect(await readCoverageEdgeRows(q, ['A', 'B'])).toEqual([row]);
    expect(calls).toEqual([
      {
        text: 'SELECT from_id::text AS from_id, to_id::text AS to_id, edge_type, provenance_class FROM link_provenance WHERE from_id = ANY($1::uuid[]) OR to_id = ANY($1::uuid[])',
        values: [['A', 'B']],
      },
    ]);
  });
});

describe('buildProjectCoverage (service) over a recording pool with no rows', () => {
  it('issues exactly the three listing reads, in order, and no edge read', async () => {
    const { q, calls } = recorder([]);
    await buildProjectCoverage('P', undefined, q as unknown as Pool);
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => /FROM (\w+) /.exec(c.text)![1])).toEqual(['contexts', 'tasks', 'technical_decisions']);
    for (const c of calls) expect(c.values).toEqual(['P']);
  });
});
