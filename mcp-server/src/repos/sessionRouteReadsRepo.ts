/**
 * sessionRouteReadsRepo — the ONLY SQL home of the id-keyed reads routes/session.routes.ts makes
 * (W3.3). Every function takes a REQUIRED Queryable first (no default) and reads no env. Moved
 * verbatim out of the route: same SQL text, same parameters; each returns the rows as the handle
 * gave them, so the route keeps every emptiness check and refusal.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** Rows of `SELECT project_id FROM sessions WHERE id = $1` — empty when the session has no row. */
export async function readSessionProjectRows(q: Queryable, sessionId: string): Promise<any[]> {
  return (await q.query('SELECT project_id FROM sessions WHERE id = $1', [sessionId])).rows;
}

/** Rows of `SELECT project_id, ended_at FROM sessions WHERE id = $1` — empty when no row. */
export async function readSessionProjectAndEndRows(q: Queryable, sessionId: string): Promise<any[]> {
  return (await q.query('SELECT project_id, ended_at FROM sessions WHERE id = $1', [sessionId])).rows;
}

/** Rows of `SELECT 1 FROM tasks WHERE id = $1` — empty when no such task exists. */
export async function readTaskExistsRows(q: Queryable, taskId: string): Promise<any[]> {
  return (await q.query('SELECT 1 FROM tasks WHERE id = $1', [taskId])).rows;
}
