/**
 * `op_events` reads for the Command backend's SSE feed.
 *
 * Every function takes a REQUIRED query-capable handle first (no default) and reads no env.
 * The handle type is declared locally so this file imports neither `pg` nor the backend's
 * database connection module. The table is written by the MCP server; Command only reads it.
 */

import { OP_EVENTS_NOTIFY_CHANNEL } from '@mandrel/contracts';

/** Minimal query-capable handle (a pool or a client satisfies it). */
export interface OpEventFeedQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** The columns an `op` frame is built from, as node-postgres returns them. */
export interface OpEventFeedRow {
  /** int8 arrives as text: a decimal string. */
  seq: string;
  op_id: string;
  target_type: string | null;
  target_id: string | null;
  project_id: string | null;
  occurred_at: Date;
}

/** The highest `seq` committed so far, as a decimal string ('0' when the table is empty). */
export async function readOpEventHead(db: OpEventFeedQueryable): Promise<string> {
  const r = await db.query('SELECT COALESCE(max(seq), 0)::text AS head FROM op_events');
  return (r.rows[0] as { head: string }).head;
}

/**
 * Up to `limit` rows with `seq` greater than `afterSeq`, in ascending NUMERIC seq order.
 * The ORDER BY names the column qualified: a bare `seq` binds to the `seq::text` output alias
 * and sorts as text (10, 11, 8, 9), and both readers advance a cursor or high-water mark
 * through these rows in order, so a text sort silently drops rows.
 */
export async function readOpEventsAfter(
  db: OpEventFeedQueryable,
  afterSeq: string,
  limit: number,
): Promise<OpEventFeedRow[]> {
  const r = await db.query(
    `SELECT seq::text AS seq, op_id, target_type, target_id::text AS target_id,
            project_id::text AS project_id, occurred_at
       FROM op_events
      WHERE seq > $1::bigint
      ORDER BY op_events.seq
      LIMIT $2`,
    [afterSeq, limit],
  );
  return r.rows as OpEventFeedRow[];
}

/** Subscribe the given (dedicated) connection to the op-events notify channel. */
export async function listenOpEventsChannel(db: OpEventFeedQueryable): Promise<void> {
  // The channel is a contracts constant, never caller input: LISTEN cannot take a parameter.
  await db.query(`LISTEN ${OP_EVENTS_NOTIFY_CHANNEL}`);
}
