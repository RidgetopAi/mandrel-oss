/**
 * sessionDetailRepo — DB-free pins: the exact session detail SQL and parameter, and the handler's
 * not-found / count-parsing behaviour over a mocked process pool.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readSessionDetailRows } from '../repos/sessionDetailRepo.js';
import { SessionManagementHandler } from '../handlers/sessionAnalytics/management/SessionManagementHandler.js';
import { db } from '../config/database.js';

vi.mock('../config/database.js', () => ({
  db: { query: vi.fn() },
}));

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

const EXPECTED_SQL = collapse(`
  SELECT s.id, s.title, s.description, s.agent_type, s.started_at, s.ended_at, s.project_id,
  s.context_summary, s.updated_at, s.metadata, s.input_tokens, s.output_tokens, s.total_tokens,
  s.tasks_updated, s.contexts_created, s.session_goal, s.tags, s.lines_added, s.lines_deleted,
  s.lines_net, s.productivity_score, s.ai_model, s.files_modified_count, s.activity_count,
  p.name as project_name,
  COALESCE((SELECT COUNT(*) FROM contexts c WHERE c.session_id = s.id AND c.archived_at IS NULL), 0) as contexts_count,
  COALESCE((SELECT COUNT(*) FROM technical_decisions td WHERE td.session_id = s.id AND td.archived_at IS NULL), 0) as decisions_count,
  COALESCE((SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id AND t.archived_at IS NULL), 0) as tasks_count,
  COALESCE((SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id AND t.archived_at IS NULL AND t.status = 'completed'), 0) as tasks_completed_count
  FROM sessions s LEFT JOIN projects p ON s.project_id = p.id WHERE s.id = $1
`);

function recorder(rows: unknown[]) {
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

describe('readSessionDetailRows', () => {
  it('runs the exact session detail SQL with [sessionId]', async () => {
    const r = recorder([{ id: 'sess-1' }]);
    const rows = await readSessionDetailRows(r.q, 'sess-1');
    expect(r.calls).toHaveLength(1);
    expect(collapse(r.calls[0].sql)).toBe(EXPECTED_SQL);
    expect(r.calls[0].params).toEqual(['sess-1']);
    expect(rows).toEqual([{ id: 'sess-1' }]);
  });

  it('returns [] on zero rows', async () => {
    expect(await readSessionDetailRows(recorder([]).q, 'sess-1')).toEqual([]);
  });
});

describe('SessionManagementHandler.getSessionDetailsWithMeta', () => {
  beforeEach(() => {
    (db as any).query.mockReset();
  });

  it('reports a missing session as not found', async () => {
    (db as any).query.mockResolvedValueOnce({ rows: [] });
    expect(await SessionManagementHandler.getSessionDetailsWithMeta('sess-9')).toEqual({
      success: false,
      message: 'Session sess-9 not found',
    });
  });

  it('parses the counts from the row and defaults the project name', async () => {
    (db as any).query.mockResolvedValueOnce({
      rows: [
        {
          id: 'sess-1',
          started_at: new Date('2026-01-01T00:00:00Z'),
          ended_at: new Date('2026-01-01T01:00:00Z'),
          project_name: null,
          contexts_count: '3',
          decisions_count: '2',
          tasks_count: '5',
          tasks_completed_count: '4',
          tasks_updated: 7,
          contexts_created: 6,
        },
      ],
    });
    const res = await SessionManagementHandler.getSessionDetailsWithMeta('sess-1');
    expect(res.success).toBe(true);
    expect(res.session.project_name).toBe('No project assigned');
    expect(res.session.duration_minutes).toBe(60);
    expect(res.session.contexts_created).toBe(3);
    expect(res.session.decisions_created).toBe(2);
    expect(res.session.tasks_created).toBe(5);
    expect(res.session.tasks_completed).toBe(4);
    expect(res.session.tasks_updated).toBe(7);
    expect(res.session.contexts_created_tracked).toBe(6);
  });
});
