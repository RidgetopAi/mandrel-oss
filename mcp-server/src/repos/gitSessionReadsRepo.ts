/**
 * gitSessionReadsRepo — the ONLY SQL home of the sessions / projects / git_commits reads the git
 * tracker and the git correlation service make (W3.3). Every function takes a REQUIRED Queryable
 * first (no default) and reads no env. Moved verbatim out of the services: same SQL text, same
 * parameters in the same order; each returns the rows as the handle gave them, so the callers
 * keep every emptiness check and refusal.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** Rows of the session's project id — empty when the session has no row. */
export async function readSessionProjectRows(q: Queryable, sessionId: string): Promise<any[]> {
  const sessionQuery = `
        SELECT project_id FROM sessions WHERE id = $1
      `;
  return (await q.query(sessionQuery, [sessionId])).rows;
}

/** Rows of the session's project id and started_at — empty when the session has no row. */
export async function readSessionProjectAndStartRows(q: Queryable, sessionId: string): Promise<any[]> {
  const sessionQuery = `
        SELECT project_id, started_at
        FROM sessions WHERE id = $1
      `;
  return (await q.query(sessionQuery, [sessionId])).rows;
}

/** Rows of the session's project root directory and git repo path — empty when no row joins. */
export async function readSessionProjectRootRows(q: Queryable, sessionId: string): Promise<any[]> {
  const sessionQuery = `
        SELECT p.root_directory, p.metadata->>'git_repo_path' as git_path
        FROM sessions s
        JOIN projects p ON s.project_id = p.id
        WHERE s.id = $1
      `;
  return (await q.query(sessionQuery, [sessionId])).rows;
}

/** Rows of the session's project id, started_at and ended_at — empty when the session has no row. */
export async function readSessionWindowRows(q: Queryable, sessionId: string): Promise<any[]> {
  const sessionQuery = `
        SELECT project_id, started_at, ended_at
        FROM sessions
        WHERE id = $1
      `;
  return (await q.query(sessionQuery, [sessionId])).rows;
}

/** A project's commits with the project name, newest author date first; `since` keeps commits on or after it. */
export async function readProjectCommitRows(q: Queryable, projectId: string, since?: Date): Promise<any[]> {
  let commitSql = `
        SELECT gc.*, p.name as project_name
        FROM git_commits gc
        JOIN projects p ON gc.project_id = p.id
        WHERE gc.project_id = $1
      `;
  const params: (string | Date)[] = [projectId];

  if (since) {
    commitSql += ` AND gc.author_date >= $2`;
    params.push(since.toISOString());
  }

  commitSql += ` ORDER BY gc.author_date DESC`;

  return (await q.query(commitSql, params)).rows;
}

/** A project's sessions (id, started_at, ended_at, agent_type), newest first. */
export async function readProjectSessionRows(q: Queryable, projectId: string): Promise<any[]> {
  return (
    await q.query(
      `
        SELECT id, started_at, ended_at, agent_type
        FROM sessions
        WHERE project_id = $1
        ORDER BY started_at DESC
      `,
      [projectId]
    )
  ).rows;
}
