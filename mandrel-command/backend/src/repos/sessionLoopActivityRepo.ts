/**
 * Loop-activity reads for the Command backend (Sessions page).
 *
 * Every function takes a REQUIRED query-capable handle first (no default) and reads no env.
 * The handle type is declared locally so this file imports neither `pg` nor the backend's
 * database connection module. The source, inbound kinds and limit are arguments.
 */

/** Minimal query-capable handle (a pool or a client satisfies it). */
export interface LoopActivityQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/** Shared SELECT body: an activity joined to its linked session and its punch task. */
const ACTIVITY_SELECT = `
  SELECT
    a.id,
    a.session_id,
    a.activity_type AS kind,
    a.occurred_at,
    a.activity_data->>'detail'     AS detail,
    a.activity_data->>'taskId'     AS task_id,
    a.activity_data->>'onBehalfOf' AS on_behalf_of,
    a.activity_data->>'recordedBy' AS recorded_by,
    a.to_session_id,
    t.title AS task_title,
    ls.title AS ls_title,
    ls.actor AS ls_actor,
    ls.display_id AS ls_display_id
  FROM session_activities a
  LEFT JOIN tasks t
    ON (a.activity_data->>'taskId') ~ '${UUID_RE}' AND t.id = (a.activity_data->>'taskId')::uuid
  LEFT JOIN sessions ls ON ls.id = a.to_session_id
`;

/**
 * Per session id: the newest loop activity plus the punch / inbound / outbound slots, one
 * batched statement. Rows carry a `slot` column.
 */
export async function findLatestLoopRows(
  db: LoopActivityQueryable,
  sessionIds: string[],
  source: string,
  inboundKinds: string[]
): Promise<any[]> {
  const sql = `
      WITH loop AS (${ACTIVITY_SELECT}
        WHERE a.session_id = ANY($1::uuid[]) AND a.activity_data->>'source' = $2
      )
      SELECT * FROM (
        SELECT DISTINCT ON (session_id) *, 'latest' AS slot FROM loop
        ORDER BY session_id, occurred_at DESC, id DESC
      ) s1
      UNION ALL
      SELECT * FROM (
        SELECT DISTINCT ON (session_id) *, 'punch' AS slot FROM loop WHERE task_id IS NOT NULL
        ORDER BY session_id, occurred_at DESC, id DESC
      ) s2
      UNION ALL
      SELECT * FROM (
        SELECT DISTINCT ON (session_id) *, 'inbound' AS slot FROM loop
        WHERE to_session_id IS NOT NULL AND kind = ANY($3::text[])
        ORDER BY session_id, occurred_at DESC, id DESC
      ) s3
      UNION ALL
      SELECT * FROM (
        SELECT DISTINCT ON (session_id) *, 'outbound' AS slot FROM loop
        WHERE to_session_id IS NOT NULL AND NOT (kind = ANY($3::text[]))
        ORDER BY session_id, occurred_at DESC, id DESC
      ) s4
    `;
  const res = await db.query(sql, [sessionIds, source, inboundKinds]);
  return res.rows;
}

/** A session's loop activity rows, newest first. */
export async function findLoopRowsForSession(
  db: LoopActivityQueryable,
  sessionId: string,
  source: string,
  limit: number
): Promise<any[]> {
  const res = await db.query(
    `${ACTIVITY_SELECT}
       WHERE a.session_id = $1 AND a.activity_data->>'source' = $2
       ORDER BY a.occurred_at DESC, a.id DESC
       LIMIT $3`,
    [sessionId, source, limit]
  );
  return res.rows;
}
