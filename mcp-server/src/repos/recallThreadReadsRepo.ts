/**
 * recallThreadReadsRepo — the ONLY SQL home of recall_thread's anchor, hydration and
 * mentioned-by reads (W3.3): the ref:<slug> context read, the per-table id8/uuid probe, the three
 * node-hydration reads, and the two `links` self-joins (mention ids, mentioned-by).
 * Every function takes a REQUIRED Queryable first (no default) and reads no env.
 * Moved verbatim out of services/recallThread.ts: same SQL text, same interpolated identifiers,
 * same parameter order. Shaping, error text and ordering stay in the service.
 * Callers pass the same pool or client the statement ran on before the move, so a test that
 * injects a recording pool still observes every statement.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

export type RecallNodeType = 'context' | 'decision' | 'task';

/** The ref:<slug> read: the contexts carrying that exact tag, newest first (LIMIT 2). */
export async function findContextsByRefTag(
  db: Queryable,
  slug: string,
  projectId: string | undefined
): Promise<{ id: string }[]> {
  const params: any[] = [slug];
  let sql =
    `SELECT id FROM contexts WHERE tags @> ARRAY[$1]::text[] AND archived_at IS NULL`;
  if (projectId) {
    params.push(projectId);
    sql += ` AND project_id = $${params.length}`;
  }
  // `id DESC` makes "newest wins" DECIDABLE. Two contexts stamped in the
  // same instant tie on created_at, and this LIMIT then picks one arbitrarily — so a cold
  // session booting on `ref:resume` could land on a different handoff depending on which
  // row was written first. Same tiebreaker the handoff head resolver already uses.
  sql += ` ORDER BY created_at DESC, id DESC LIMIT 2`;
  return (await db.query(sql, params)).rows;
}

/** The fixed probe list, in probe order (a trusted constant, never input). */
const ANCHOR_PROBE_TABLES: { type: RecallNodeType; table: string }[] = [
  { type: 'context', table: 'contexts' },
  { type: 'decision', table: 'technical_decisions' },
  { type: 'task', table: 'tasks' },
];

/**
 * The id8 / full-uuid probe across the three entity tables, one statement per table in order.
 * Returns ALL hits (up to 5 per table) so the caller can report ambiguity honestly.
 */
export async function findAnchorIdHits(
  db: Queryable,
  isFull: boolean,
  raw: string,
  hexOnly: string,
  projectId: string | undefined
): Promise<{ id: string; type: RecallNodeType }[]> {
  const hits: { id: string; type: RecallNodeType }[] = [];
  for (const { type, table } of ANCHOR_PROBE_TABLES) {
    const params: any[] = [isFull ? raw.toLowerCase() : hexOnly];
    let where = isFull ? `id::text = $1` : `id::text LIKE $1 || '%'`;
    if (projectId) {
      params.push(projectId);
      where += ` AND project_id = $${params.length}`;
    }
    const rows = (
      await db.query(`SELECT id::text AS id FROM ${table} WHERE ${where} LIMIT 5`, params)
    ).rows;
    for (const r of rows) hits.push({ id: r.id, type });
  }
  return hits;
}

export async function loadContextsForHydration(db: Queryable, ids: string[]) {
  return (
    await db.query(
      `SELECT id::text AS id, content, created_at, context_type, metadata
           FROM contexts WHERE id = ANY($1::uuid[])`,
      [ids]
    )
  ).rows;
}

export async function loadDecisionsForHydration(db: Queryable, ids: string[]) {
  return (
    await db.query(
      `SELECT id::text AS id, title, rationale, description, decision_date,
                status, outcome_status, implementation_status, updated_at, metadata
           FROM technical_decisions WHERE id = ANY($1::uuid[])`,
      [ids]
    )
  ).rows;
}

export async function loadTasksForHydration(db: Queryable, ids: string[]) {
  return (
    await db.query(
      `SELECT id::text AS id, title, description, created_at,
                status, updated_at, metadata
           FROM tasks WHERE id = ANY($1::uuid[])`,
      [ids]
    )
  ).rows;
}

/** Ids of records whose inbound name-scan `related_to` edge points at a member of another task spine. */
export async function loadMentionIdRows(
  db: Queryable,
  anchorId: string,
  mentionCreatedBy: string
): Promise<{ id: string }[]> {
  return (
    await db.query(
      `SELECT DISTINCT r.from_id::text AS id
         FROM links r
         JOIN links m ON m.from_id = r.from_id
                     AND m.edge_type = 'informs'
                     AND m.to_type = 'task'
                     AND m.to_id <> $1::uuid
        WHERE r.to_id = $1::uuid AND r.edge_type = 'related_to' AND r.created_by = $2`,
      [anchorId, mentionCreatedBy]
    )
  ).rows as { id: string }[];
}

/** Every record with an inbound related_to edge to the anchor and an informs edge to a DIFFERENT task. */
export async function loadMentionedByRows(
  db: Queryable,
  anchorId: string
): Promise<{ id: string; type: RecallNodeType; task_id: string }[]> {
  return (
    await db.query(
      `SELECT r.from_id::text AS id, r.from_type AS type, m.to_id::text AS task_id
         FROM links r
         JOIN links m ON m.from_id = r.from_id
                     AND m.edge_type = 'informs'
                     AND m.to_type = 'task'
                     AND m.to_id <> $1::uuid
        WHERE r.to_id = $1::uuid AND r.edge_type = 'related_to'
        ORDER BY m.created_at ASC, m.id ASC`,
      [anchorId]
    )
  ).rows as { id: string; type: RecallNodeType; task_id: string }[];
}
