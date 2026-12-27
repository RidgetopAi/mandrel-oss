/**
 * sessionLoopActivityRepo — DB-free pin of both statements (whitespace collapsed), their
 * parameter arrays, and the rows pass-through.
 */
import { findLatestLoopRows, findLoopRowsForSession } from '../repos/sessionLoopActivityRepo';

function recorder(rows: any[] = []) {
  const calls: { text: string; values: unknown[] | undefined }[] = [];
  const handle = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return { rows };
    },
  };
  return { calls, handle };
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

const SELECT_BODY =
  'SELECT a.id, a.session_id, a.activity_type AS kind, a.occurred_at, ' +
  "a.activity_data->>'detail' AS detail, a.activity_data->>'taskId' AS task_id, " +
  "a.activity_data->>'onBehalfOf' AS on_behalf_of, a.activity_data->>'recordedBy' AS recorded_by, " +
  'a.to_session_id, t.title AS task_title, ls.title AS ls_title, ls.actor AS ls_actor, ' +
  'ls.display_id AS ls_display_id FROM session_activities a LEFT JOIN tasks t ON ' +
  "(a.activity_data->>'taskId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' " +
  "AND t.id = (a.activity_data->>'taskId')::uuid LEFT JOIN sessions ls ON ls.id = a.to_session_id";

const LATEST_SQL =
  'WITH loop AS ( ' + SELECT_BODY +
  " WHERE a.session_id = ANY($1::uuid[]) AND a.activity_data->>'source' = $2 ) " +
  "SELECT * FROM ( SELECT DISTINCT ON (session_id) *, 'latest' AS slot FROM loop ORDER BY session_id, occurred_at DESC, id DESC ) s1 " +
  "UNION ALL SELECT * FROM ( SELECT DISTINCT ON (session_id) *, 'punch' AS slot FROM loop WHERE task_id IS NOT NULL ORDER BY session_id, occurred_at DESC, id DESC ) s2 " +
  "UNION ALL SELECT * FROM ( SELECT DISTINCT ON (session_id) *, 'inbound' AS slot FROM loop WHERE to_session_id IS NOT NULL AND kind = ANY($3::text[]) ORDER BY session_id, occurred_at DESC, id DESC ) s3 " +
  "UNION ALL SELECT * FROM ( SELECT DISTINCT ON (session_id) *, 'outbound' AS slot FROM loop WHERE to_session_id IS NOT NULL AND NOT (kind = ANY($3::text[])) ORDER BY session_id, occurred_at DESC, id DESC ) s4";

const LIST_SQL =
  SELECT_BODY +
  " WHERE a.session_id = $1 AND a.activity_data->>'source' = $2 ORDER BY a.occurred_at DESC, a.id DESC LIMIT $3";

describe('sessionLoopActivityRepo', () => {
  it('findLatestLoopRows: exact statement, [ids, source, inboundKinds], returns the handle rows array', async () => {
    const rows = [{ id: 1, slot: 'latest' }];
    const { calls, handle } = recorder(rows);
    const out = await findLatestLoopRows(handle, ['s-1', 's-2'], 'loop', ['assigned', 'handoff']);
    expect(out).toBe(rows);
    expect(calls).toHaveLength(1);
    expect(collapse(calls[0].text)).toBe(LATEST_SQL);
    expect(calls[0].values).toEqual([['s-1', 's-2'], 'loop', ['assigned', 'handoff']]);
  });

  it('findLoopRowsForSession: exact statement, [sessionId, source, limit], returns the handle rows array', async () => {
    const rows = [{ id: 2 }];
    const { calls, handle } = recorder(rows);
    const out = await findLoopRowsForSession(handle, 's-1', 'loop', 25);
    expect(out).toBe(rows);
    expect(calls).toHaveLength(1);
    expect(collapse(calls[0].text)).toBe(LIST_SQL);
    expect(calls[0].values).toEqual(['s-1', 'loop', 25]);
  });

  it('both return an empty list for zero rows', async () => {
    const { handle } = recorder([]);
    expect(await findLatestLoopRows(handle, ['s-1'], 'loop', [])).toEqual([]);
    expect(await findLoopRowsForSession(handle, 's-1', 'loop', 1)).toEqual([]);
  });
});
