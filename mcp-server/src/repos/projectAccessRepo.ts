/**
 * projectAccessRepo — reads a user's project membership (project_members). Read-only; takes a
 * REQUIRED Queryable and reads no env.
 */
import type { ProjectMembership } from '@mandrel/contracts';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The user's membership of the project, or null when it holds no grant. Its role is the grant row's stored role. */
export async function readProjectMembership(
  q: Queryable,
  userId: string,
  projectId: string
): Promise<ProjectMembership | null> {
  const r = await q.query('SELECT role FROM project_members WHERE user_id = $1 AND project_id = $2', [userId, projectId]);
  return r.rows.length > 0 ? { role: r.rows[0].role as string } : null;
}

/** Every grant the user holds: project id -> the grant row's stored role. One read, no project filter. */
export async function readProjectGrantRoles(q: Queryable, userId: string): Promise<Map<string, ProjectMembership>> {
  const r = await q.query('SELECT project_id, role FROM project_members WHERE user_id = $1', [userId]);
  const grants = new Map<string, ProjectMembership>();
  for (const row of r.rows) grants.set(String(row.project_id), { role: row.role as string });
  return grants;
}
