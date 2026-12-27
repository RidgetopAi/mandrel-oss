/**
 * principalsRepo — the sanctioned SQL home for reading a principal out of principals
 * (W3.2 punch 7). Three lookups, each taking a REQUIRED Queryable first (no default, so a
 * caller inside a unit of work cannot reach for the process pool by accident), each selecting
 * only the columns a principal needs, each returning ACTIVE rows only: an inactive row is not
 * a principal. This module reads no env.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

export interface PrincipalRow {
  id: string;
  kind: string;
  username: string;
  role: string;
  is_active: boolean;
}

const COLUMNS = 'id, kind, username, role, is_active';

/** The instance principal: the one kind = 'service' row (a unique partial index guarantees one). */
export async function findInstancePrincipal(q: Queryable): Promise<PrincipalRow | null> {
  const r = await q.query<PrincipalRow>(
    `SELECT ${COLUMNS} FROM principals WHERE kind = 'service' AND is_active = true LIMIT 1`
  );
  return r.rows[0] ?? null;
}

/** A principal by its principals.id. */
export async function findPrincipalById(q: Queryable, id: string): Promise<PrincipalRow | null> {
  const r = await q.query<PrincipalRow>(
    `SELECT ${COLUMNS} FROM principals WHERE id = $1 AND is_active = true`,
    [id]
  );
  return r.rows[0] ?? null;
}

/** The principal whose better-auth user id (principals.auth_user_id) equals `authUserId`. */
export async function findPrincipalByAuthUserId(q: Queryable, authUserId: string): Promise<PrincipalRow | null> {
  const r = await q.query<PrincipalRow>(
    `SELECT ${COLUMNS} FROM principals WHERE auth_user_id = $1 AND is_active = true LIMIT 1`,
    [authUserId]
  );
  return r.rows[0] ?? null;
}

/**
 * Set a principal's default project ONLY when it has none (W3.2 punch 10). ONE statement
 * (UPDATE ... WHERE default_project_id IS NULL), so it can never overwrite a default that is
 * already set. Returns true when it changed a row.
 */
export async function setDefaultProjectIfNull(q: Queryable, principalId: string, projectId: string): Promise<boolean> {
  const r = await q.query(
    `UPDATE principals SET default_project_id = $2 WHERE id = $1 AND default_project_id IS NULL`,
    [principalId, projectId]
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * The project the retired RAM-slot fallback used to pick for a caller with
 * nothing else: the one NAMED `bootstrapName`, ELSE the most
 * recently updated; ties by id DESC (the same total order listProjects uses). Null when there
 * are no projects.
 */
export async function findLegacyFallbackProjectId(q: Queryable, bootstrapName: string): Promise<string | null> {
  const r = await q.query<{ id: string }>(
    `SELECT id FROM projects
      ORDER BY (name = $1) DESC,
               updated_at DESC, id DESC
      LIMIT 1`,
    [bootstrapName]
  );
  return r.rows[0]?.id ?? null;
}
