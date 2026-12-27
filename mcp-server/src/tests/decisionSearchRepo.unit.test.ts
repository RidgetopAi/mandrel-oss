/**
 * decisionSearchRepo — unit test on a recording Queryable (no database query).
 *
 * Pins the exact statement text and bound parameters of the decision_search page read and
 * its COUNT, so the move of the builder out of the handler stays byte-for-byte honest.
 * Statement text is compared with whitespace runs collapsed.
 */
import { describe, test, expect } from 'vitest';

import type { Queryable } from '../infra/db/unitOfWork.js';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';
import { searchDecisionRows, countDecisionRows } from '../repos/decisionSearchRepo.js';

// The tag-match parameter the shared id/tag predicate binds for the query 'zzz query'.
const TAG_PARAM = '%zzz query%';

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

function recorder(rows: any[]): { q: Queryable; calls: Array<{ sql: string; params: any[] }> } {
  const calls: Array<{ sql: string; params: any[] }> = [];
  const q = {
    query: async (sql: string, params: any[] = []) => {
      calls.push({ sql: collapse(sql), params });
      return { rows };
    },
  } as unknown as Queryable;
  return { q, calls };
}

describe('searchDecisionRows', () => {
  test('default request: project + not-archived, newest first, LIMIT only; returns the handle rows', async () => {
    const rows = [{ id: 'a' }];
    const { q, calls } = recorder(rows);
    const out = await searchDecisionRows(q, {}, 'proj', null, 20, 0);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toBe(
      'SELECT * FROM technical_decisions WHERE project_id = $1 AND archived_at IS NULL ' +
        'ORDER BY decision_date DESC, id DESC LIMIT $2'
    );
    expect(calls[0].params).toEqual(['proj', 20]);
    expect(out).toBe(rows);
  });

  test('every filter, includeArchived, oldest, limit 10 offset 40', async () => {
    const { q, calls } = recorder([]);
    const dateFrom = new Date('2026-01-01T00:00:00Z');
    const dateTo = new Date('2026-02-01T00:00:00Z');
    await searchDecisionRows(
      q,
      {
        decisionType: 'architecture',
        status: 'active',
        outcomeStatus: 'failed',
        implementationStatus: 'planned',
        answerStatus: 'open',
        impactLevel: 'high',
        component: 'db',
        tags: ['t1', 't2'],
        dateFrom,
        dateTo,
        includeArchived: true,
        sortDirection: 'oldest',
      } as any,
      'proj',
      null,
      10,
      40
    );
    expect(calls[0].sql).toBe(
      'SELECT * FROM technical_decisions WHERE project_id = $1 ' +
        'AND decision_type = $2 AND status = $3 AND outcome_status = $4 ' +
        'AND implementation_status = $5 AND answer_status = $6 AND impact_level = $7 ' +
        'AND $8 = ANY(affected_components) AND tags && $9 ' +
        'AND decision_date >= $10 AND decision_date <= $11 ' +
        'ORDER BY decision_date ASC, id ASC LIMIT $12 OFFSET $13'
    );
    expect(calls[0].params).toEqual([
      'proj', 'architecture', 'active', 'failed', 'planned', 'open', 'high', 'db',
      ['t1', 't2'], dateFrom, dateTo, 10, 40,
    ]);
  });

  test('semantic query with an embedding literal pins the whole statement', async () => {
    const { q, calls } = recorder([]);
    await searchDecisionRows(q, { query: 'zzz query' }, 'proj', '[0.1,0.2]', 20, 0);
    const col = activeEmbeddingColumn();
    const tagMatch = '(EXISTS (SELECT 1 FROM unnest(tags) AS _tag WHERE _tag ILIKE $4))';
    const expected = collapse(`
      SELECT *,
        CASE WHEN ${col} IS NULL THEN 0
             ELSE 1 - (${col} <=> $3::vector) END
        + (CASE WHEN ${tagMatch} THEN 1 ELSE 0 END) AS search_score
      FROM technical_decisions
      WHERE project_id = $1 AND archived_at IS NULL
      AND (
        ${col} IS NOT NULL OR
        title ILIKE $5 OR
        description ILIKE $5 OR
        rationale ILIKE $5 OR
        problem_statement ILIKE $5 OR
        word_similarity($2,
          coalesce(title,'') || ' ' || coalesce(description,'') || ' ' ||
          coalesce(rationale,'') || ' ' || coalesce(problem_statement,'')) > 0.1
        OR ${tagMatch}
      )
      ORDER BY search_score DESC, decision_date DESC, id DESC LIMIT $6`);
    expect(calls[0].sql).toBe(expected);
    expect(calls[0].params).toEqual(['proj', 'zzz query', '[0.1,0.2]', TAG_PARAM, '%zzz query%', 20]);
  });
});

describe('countDecisionRows', () => {
  test('wraps the default statement without ORDER BY and LIMIT', async () => {
    const { q, calls } = recorder([{ count: 7 }]);
    const n = await countDecisionRows(q, {}, 'proj');
    expect(calls[0].sql).toBe(
      'SELECT COUNT(*)::int AS count FROM ( SELECT * FROM technical_decisions ' +
        'WHERE project_id = $1 AND archived_at IS NULL) AS filtered'
    );
    expect(calls[0].params).toEqual(['proj']);
    expect(n).toBe(7);
  });

  test('a semantic count binds no embedding parameter; zero rows count as 0', async () => {
    const { q, calls } = recorder([]);
    const n = await countDecisionRows(q, { query: 'zzz query' }, 'proj');
    expect(n).toBe(0);
    expect(calls[0].sql).not.toContain('::vector');
    expect(calls[0].params).toEqual(['proj', 'zzz query', TAG_PARAM, '%zzz query%']);
  });
});
