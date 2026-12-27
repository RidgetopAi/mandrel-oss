/**
 * projectCreateRepo — the sanctioned SQL home for creating a project and its creator grant.
 * Both functions take a REQUIRED Queryable, so the caller decides whether they share one
 * transaction (services/projectCreateGrant.ts runs them on one unit-of-work handle).
 * This module reads no env.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

export interface ProjectInsertValues {
  name: string;
  description: string | null;
  status: string | null;
  gitRepoUrl: string | null;
  rootDirectory: string | null;
  metadata: Record<string, unknown>;
}

/** INSERT the project (status defaults to 'active' at the DB level when null) and return the row. */
export async function insertProject(q: Queryable, v: ProjectInsertValues): Promise<Record<string, any>> {
  const r = await q.query(
    `INSERT INTO projects (name, description, status, git_repo_url, root_directory, metadata)
     VALUES ($1, $2, COALESCE($3, 'active'), $4, $5, $6)
     RETURNING *`,
    [v.name, v.description, v.status, v.gitRepoUrl, v.rootDirectory, JSON.stringify(v.metadata)]
  );
  return r.rows[0];
}

/** Grant `userId` access to the project it created (granted_by = the grantee); idempotent. */
export async function insertCreatorGrant(q: Queryable, userId: string, projectId: string): Promise<void> {
  await q.query(
    `INSERT INTO project_members (user_id, project_id, granted_by)
     VALUES ($1, $2, $1)
     ON CONFLICT DO NOTHING`,
    [userId, projectId]
  );
}
