/**
 * reprojectRepo — the ONLY SQL home of project_move_record's statements: the project lookup,
 * the record row's lock-and-read and its project_id UPDATE, the satellite followers, the
 * typed-edge classification and re-stamps, and the stranded-position count. Every function
 * takes a REQUIRED Queryable first (no default, so a caller cannot reach for the process pool
 * by accident) and reads no env. The SQL text, its interpolated identifiers and its
 * parameter order are moved VERBATIM from services/reproject.ts; the move's transaction,
 * the edge policy's reading of the counts and the registries (config/reprojectConfig.ts) stay
 * in the service. The interpolated table and column names arrive as parameters taken from
 * that frozen registry, never from caller input.
 */
import type { QueryResult } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The three-way polymorphic lookup of each touching edge's OTHER endpoint's project. */
const OTHER_ENDPOINT_CTE = `
    WITH touched AS (
      SELECT l.id,
             CASE WHEN l.from_id = $1 THEN l.to_id   ELSE l.from_id   END AS other_id,
             CASE WHEN l.from_id = $1 THEN l.to_type ELSE l.from_type END AS other_type
        FROM links l
       WHERE l.from_id = $1 OR l.to_id = $1
    ),
    resolved AS (
      SELECT t.id,
             COALESCE(
               (SELECT c.project_id FROM contexts c
                 WHERE t.other_type = 'context'  AND c.id = t.other_id),
               (SELECT d.project_id FROM technical_decisions d
                 WHERE t.other_type = 'decision' AND d.id = t.other_id),
               (SELECT k.project_id FROM tasks k
                 WHERE t.other_type = 'task'     AND k.id = t.other_id)
             )::text AS other_project
        FROM touched t
    )`;

/** Up to two projects matching an id or a name (two means the identifier is ambiguous). */
export function findProjectsByIdOrName(
  db: Queryable,
  identifier: string,
): Promise<QueryResult<{ id: string; name: string }>> {
  return db.query(
    `SELECT id::text AS id, name FROM projects WHERE id::text = $1 OR name = $1 LIMIT 2`,
    [identifier],
  );
}

/** Lock the record row and read its BEFORE state (project, created-at, session). */
export function lockRecordForMove(
  db: Queryable,
  table: string,
  createdAtColumn: string,
  recordId: string,
): Promise<QueryResult> {
  return db.query(
    `SELECT project_id::text AS project_id, ${createdAtColumn} AS created_at,
              session_id::text AS session_id
         FROM ${table} WHERE id = $1 FOR UPDATE`,
    [recordId],
  );
}

/** The record row itself: project_id ONLY. */
export function setRecordProject(
  db: Queryable,
  table: string,
  recordId: string,
  destinationId: string,
): Promise<QueryResult> {
  return db.query(`UPDATE ${table} SET project_id = $2 WHERE id = $1`, [recordId, destinationId]);
}

/** One follower satellite: its rows keyed to the record move from the source project to the destination. */
export function followSatellite(
  db: Queryable,
  table: string,
  predicate: string,
  recordId: string,
  destinationId: string,
  sourceId: string | null,
): Promise<QueryResult> {
  return db.query(
    `UPDATE ${table} SET project_id = $2 WHERE (${predicate}) AND project_id = $3`,
    [recordId, destinationId, sourceId],
  );
}

/** Edges with the record at either endpoint — the population the edge policy runs over. */
export async function countTouchingEdges(db: Queryable, recordId: string): Promise<number> {
  const r = await db.query(`${OTHER_ENDPOINT_CTE} SELECT count(*)::int AS c FROM resolved`, [recordId]);
  return r.rows[0].c as number;
}

/** Both endpoints in the destination → re-stamp project_id and strip the given cross-project markers. */
export function restampEdges(
  db: Queryable,
  recordId: string,
  destinationId: string,
  stripKeys: string,
): Promise<QueryResult> {
  return db.query(
    `${OTHER_ENDPOINT_CTE}
         UPDATE links SET project_id = $2::uuid, metadata = metadata ${stripKeys}
           FROM resolved r
          WHERE links.id = r.id AND r.other_project = $2`,
    [recordId, destinationId],
  );
}

/** The other endpoint is in a different project → keep the stamp, mark the edge crossing. */
export function markCrossProjectEdges(
  db: Queryable,
  recordId: string,
  destinationId: string,
): Promise<QueryResult> {
  return db.query(
    `${OTHER_ENDPOINT_CTE}
         UPDATE links SET metadata = metadata || jsonb_build_object(
                            'cross_project', true, 'cross_project_via', 'reproject')
           FROM resolved r
          WHERE links.id = r.id
            AND r.other_project IS NOT NULL
            AND r.other_project <> $2`,
    [recordId, destinationId],
  );
}

/** Edges whose other endpoint resolves to no record. */
export async function countDanglingEdges(db: Queryable, recordId: string): Promise<number> {
  const r = await db.query(
    `${OTHER_ENDPOINT_CTE} SELECT count(*)::int AS c FROM resolved WHERE other_project IS NULL`,
    [recordId],
  );
  return r.rows[0].c as number;
}

/**
 * Per-caller cursors in one caller-slot table still pointing at the record in the source project.
 *
 * The tables this iterates are the 'caller-slot' class — today `branch_positions` and
 * `active_thread_anchors` — and NEITHER carries an `archived_at` column: a cursor is
 * opened and closed, never soft-deleted. The population is
 * `REPROJECT_SATELLITES.filter(kind === 'caller-slot')`, and
 * reprojectSatelliteCoverage.contract.test.ts G3 proves every column named there exists
 * on its table, so a future caller-slot table cannot be added here unseen.
 */
export async function countCallerSlotPositions(
  db: Queryable,
  table: string,
  predicate: string,
  recordId: string,
  sourceId: string,
): Promise<number> {
  // SOFT-DELETE-EXEMPT: caller-slot tables have no archived_at column, so there is no archived row to exclude
  const r = await db.query(
    `SELECT count(*)::int AS c FROM ${table} WHERE (${predicate}) AND project_id = $2`,
    [recordId, sourceId],
  );
  return r.rows[0].c as number;
}
