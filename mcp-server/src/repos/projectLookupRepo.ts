/**
 * projectLookupRepo — the ONLY SQL home of the project record lookups behind
 * services/projectLookup.ts. Every function takes a REQUIRED Queryable first (no default)
 * and reads no env. Moved verbatim out of handlers/project.ts: same SQL text, same parameters.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The column an identifier is matched against; decided by the service, never caller text. */
export type ProjectLookupField = 'id' | 'name';

/** One projects row (non-aggregate columns), plus `context_count` when the counting read ran. */
export interface ProjectLookupRow {
  id: string;
  name: string;
  description: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
  git_repo_url: string | null;
  root_directory: string | null;
  metadata: unknown;
  context_count?: string | number;
}

/** The projects row for `field = identifier`, with no statement over `contexts`; undefined when absent. */
export async function readProjectRow(
  q: Queryable,
  field: ProjectLookupField,
  identifier: string,
): Promise<ProjectLookupRow | undefined> {
  return (
    await q.query(`
    SELECT
      p.id, p.name, p.description, p.status,
      p.created_at, p.updated_at, p.git_repo_url,
      p.root_directory, p.metadata
    FROM projects p
    WHERE p.${field} = $1
  `, [identifier])
  ).rows[0];
}

/** The same row plus the project's context count (archived contexts only when asked). */
export async function readProjectRowWithContextCount(
  q: Queryable,
  field: ProjectLookupField,
  identifier: string,
  includeArchived: boolean,
): Promise<ProjectLookupRow | undefined> {
  return (
    await q.query(`
      SELECT 
        p.id, p.name, p.description, p.status,
        p.created_at, p.updated_at, p.git_repo_url,
        p.root_directory, p.metadata,
        (SELECT count(*) FROM contexts c WHERE c.project_id = p.id${includeArchived ? '' : ' AND c.archived_at IS NULL'}) AS context_count
      FROM projects p
      WHERE p.${field} = $1
    `, [identifier])
  ).rows[0];
}
