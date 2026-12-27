/**
 * taskEdgeBackfillRepo — the ONLY SQL home of the task-edge backfill's four table statements:
 * the in-scope tasks fetch, the backfill links' edge-type count, and the undo's count and
 * delete. Every function takes a REQUIRED Queryable first (no default, so a caller cannot
 * reach for the process pool by accident) and reads no env. The SQL and each optional-parameter
 * builder are moved VERBATIM from services/taskEdgeBackfill.ts; the passes stay in the service.
 * The dry run's always-rolled-back transaction (BEGIN, the work, ROLLBACK) lives here too, as
 * withRolledBackTransaction.
 */
import type { PoolClient } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The structural slice of a pg Pool the rolled-back transaction needs: check out one client. */
export interface ClientSource {
  connect(): Promise<PoolClient>;
}

/**
 * Run `fn` on ONE client inside a transaction that is ALWAYS rolled back — never committed,
 * whether `fn` returns or throws. A failing ROLLBACK is swallowed (the connection may already
 * be unusable; releasing it discards the transaction anyway) so it can never mask the work's
 * own error or value. The client is released exactly once, after the ROLLBACK attempt. If BEGIN
 * itself throws, `fn` never runs and that error propagates.
 */
export async function withRolledBackTransaction<T>(
  pool: ClientSource,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await fn(client);
  } finally {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* swallowed: see the function doc */
    }
    client.release();
  }
}

/** A task carrying tags and/or dependencies — the shape the backfill passes consume. */
export interface TaskEdgeBackfillTaskRow {
  id: string;
  project_id: string;
  tags: string[] | null;
  dependencies: string[] | null;
}

/**
 * Fetch the tasks in scope: those carrying tags and/or dependencies (anything else can mint
 * nothing, so processing it would be pure noise in the report).
 */
export async function fetchBackfillTasks(
  db: Queryable,
  opts: { projectId?: string; limit?: number }
): Promise<TaskEdgeBackfillTaskRow[]> {
  const params: any[] = [];
  let sql = `SELECT id::text AS id, project_id::text AS project_id, tags, dependencies
               FROM tasks
              WHERE ((tags IS NOT NULL AND array_length(tags, 1) > 0)
                  OR (dependencies IS NOT NULL AND array_length(dependencies, 1) > 0))`;
  if (opts.projectId) {
    params.push(opts.projectId);
    sql += ` AND project_id = $${params.length}`;
  }
  sql += ` ORDER BY created_at ASC`;
  if (opts.limit && opts.limit > 0) {
    params.push(opts.limit);
    sql += ` LIMIT $${params.length}`;
  }
  const res = await db.query(sql, params);
  return res.rows;
}

/** Count edges by type for the given provenance stamps, within an optional project. */
export async function countLinksByEdgeType(
  db: Queryable,
  createdBy: readonly string[],
  projectId?: string
): Promise<Record<string, number>> {
  const params: any[] = [createdBy];
  let sql = `SELECT edge_type, count(*)::int AS c FROM links WHERE created_by = ANY($1)`;
  if (projectId) {
    params.push(projectId);
    sql += ` AND project_id = $${params.length}`;
  }
  sql += ` GROUP BY edge_type`;
  const res = await db.query(sql, params);
  const out: Record<string, number> = {};
  for (const r of res.rows) out[r.edge_type] = r.c;
  return out;
}

/** The undo's provenance predicate and parameters, shared by its count and its delete. */
function undoPredicate(createdBy: readonly string[], projectId?: string): { where: string; params: any[] } {
  const params: any[] = [createdBy];
  let where = `created_by = ANY($1)`;
  if (projectId) {
    params.push(projectId);
    where += ` AND project_id = $${params.length}`;
  }
  return { where, params };
}

/** How many links the undo would remove. */
export async function countUndoableLinks(
  db: Queryable,
  createdBy: readonly string[],
  projectId?: string
): Promise<number> {
  const { where, params } = undoPredicate(createdBy, projectId);
  const res = await db.query(`SELECT count(*)::int AS c FROM links WHERE ${where}`, params);
  return res.rows[0].c;
}

/** Delete the links the backfill minted; returns how many were removed. */
export async function deleteBackfillLinks(
  db: Queryable,
  createdBy: readonly string[],
  projectId?: string
): Promise<number> {
  const { where, params } = undoPredicate(createdBy, projectId);
  const res = await db.query(`DELETE FROM links WHERE ${where} RETURNING id`, params);
  return res.rowCount ?? res.rows.length;
}

/**
 * The pasteable, provenance-scoped undo statement the backfill report prints — the same
 * `created_by` list the undo's predicate keys on, spelled out as a literal array.
 */
export function undoStatementText(createdBy: readonly string[]): string {
  return `DELETE FROM links WHERE created_by = ANY(ARRAY[${createdBy.map((c) => `'${c}'`).join(', ')}]);`;
}
