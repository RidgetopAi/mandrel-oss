/**
 * scopeLadderRepo — the SQL behind the D3 scope ladder's injected readers (W3.2 punch 11).
 * Read-only. Every function takes a REQUIRED Queryable first and reads no env. The
 * principal_project_state row read itself is principalProjectStateRepo.readPrincipalProjectState.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

export async function projectExists(q: Queryable, projectId: string): Promise<boolean> {
  const r = await q.query('SELECT 1 FROM projects WHERE id = $1', [projectId]);
  return r.rows.length > 0;
}

/** principals.default_project_id for the principal, or null. */
export async function readDefaultProjectId(q: Queryable, principalId: string): Promise<string | null> {
  const r = await q.query<{ default_project_id: string | null }>(
    'SELECT default_project_id FROM principals WHERE id = $1',
    [principalId]
  );
  return r.rows[0]?.default_project_id ?? null;
}

/** Up to `limit` project ids, in id order (the caller only needs to tell one from several). */
export async function listProjectIds(q: Queryable, limit: number): Promise<string[]> {
  const r = await q.query<{ id: string }>('SELECT id FROM projects ORDER BY id LIMIT $1', [limit]);
  return r.rows.map((row) => row.id);
}

/** Up to `limit` project ids the user holds a project_members grant on, in id order. */
export async function listGrantedProjectIds(q: Queryable, principalId: string, limit: number): Promise<string[]> {
  const r = await q.query<{ project_id: string }>(
    'SELECT project_id FROM project_members WHERE user_id = $1 ORDER BY project_id LIMIT $2',
    [principalId, limit]
  );
  return r.rows.map((row) => row.project_id);
}
