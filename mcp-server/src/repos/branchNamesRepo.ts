/**
 * branchNamesRepo — the ONLY SQL home of branch_names (migration 112). Every function takes a
 * REQUIRED Queryable first (no default, so a unit of work cannot reach for the process pool by
 * accident) and reads no env. The claim transaction (BEGIN / COMMIT / ROLLBACK, the outcomes
 * and the 23505 re-read) stays in services/branchNames.ts; these are only its data statements.
 *
 *   selectBranchNameHolder           — who holds (project, name), as name OR alias.
 *   selectCurrentNameInProject       — a spine's current (non-alias) name within a project.
 *   selectCurrentNameBySpine         — the same, with no project filter.
 *   markBranchNameAlias              — demote a name to an alias.
 *   unmarkBranchNameAlias            — promote an alias back to the current name.
 *   insertBranchName                 — a new current (non-alias) name.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The raw `SELECT *` row of branch_names. */
export interface BranchNameDbRow {
  project_id: string;
  name: string;
  spine_id: string;
  spine_type: string;
  is_alias: boolean;
}

export async function selectBranchNameHolder(
  q: Queryable,
  projectId: string,
  name: string
): Promise<BranchNameDbRow | undefined> {
  const r = await q.query('SELECT * FROM branch_names WHERE project_id = $1 AND name = $2', [
    projectId,
    name,
  ]);
  return r.rows[0];
}

export async function selectCurrentNameInProject(
  q: Queryable,
  projectId: string,
  spineId: string
): Promise<string | undefined> {
  const r = await q.query(
    'SELECT name FROM branch_names WHERE project_id = $1 AND spine_id = $2 AND NOT is_alias',
    [projectId, spineId]
  );
  return r.rows[0]?.name;
}

export async function selectCurrentNameBySpine(
  q: Queryable,
  spineId: string
): Promise<string | undefined> {
  const r = await q.query('SELECT name FROM branch_names WHERE spine_id = $1 AND NOT is_alias', [
    spineId,
  ]);
  return r.rows[0]?.name;
}

export async function markBranchNameAlias(
  q: Queryable,
  projectId: string,
  name: string
): Promise<void> {
  await q.query('UPDATE branch_names SET is_alias = true WHERE project_id = $1 AND name = $2', [
    projectId,
    name,
  ]);
}

export async function unmarkBranchNameAlias(
  q: Queryable,
  projectId: string,
  name: string
): Promise<void> {
  await q.query('UPDATE branch_names SET is_alias = false WHERE project_id = $1 AND name = $2', [
    projectId,
    name,
  ]);
}

export async function insertBranchName(
  q: Queryable,
  projectId: string,
  name: string,
  spineId: string,
  spineType: string
): Promise<void> {
  await q.query(
    'INSERT INTO branch_names (project_id, name, spine_id, spine_type, is_alias) VALUES ($1, $2, $3, $4, false)',
    [projectId, name, spineId, spineType]
  );
}
