/**
 * waitingOnHumanRepo — the ONLY SQL home of the waiting-on-a-human briefing section's five
 * reads on tasks / technical_decisions: the blocked-on list, the populated-column count, the
 * status-only fallback list, the fallback precision counts and the live tag list. Every
 * function takes a REQUIRED Queryable first (no default) and reads no env. Moved verbatim
 * out of services/waitingOnHuman.ts: same SQL text, same parameters in the same order.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** One tasks row as the section selects it; `blocked_on` / `due_at` exist only when asked for. */
export interface WaitingTaskRow {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  created_at: Date;
  blocked_on?: string | null;
  due_at?: Date | null;
}

/**
 * The blocked-on list. `includeDueAt` mirrors the capability probe's `due_at` verdict: the
 * column is named in the SELECT only when true.
 */
export async function listBlockedOnTasks(
  db: Queryable,
  projectId: string,
  openTaskStatuses: readonly string[],
  blockedOn: string,
  limit: number,
  includeDueAt: boolean,
): Promise<WaitingTaskRow[]> {
  const dueCol = includeDueAt ? ', due_at' : '';
  return (
    await db.query(
      `SELECT id, title, description, status, priority, created_at, blocked_on${dueCol}
           FROM tasks
          WHERE project_id = $1 AND archived_at IS NULL
            AND status = ANY($2)
            AND blocked_on = $3
          ORDER BY created_at DESC, id DESC
          LIMIT $4`,
      [projectId, openTaskStatuses as string[], blockedOn, limit],
    )
  ).rows;
}

/** How many live tasks in the project carry any blocked_on value. */
export async function countBlockedOnPopulated(db: Queryable, projectId: string): Promise<number> {
  return (
    await db.query(
      `SELECT count(*)::int AS n
           FROM tasks
          WHERE project_id = $1 AND archived_at IS NULL AND blocked_on IS NOT NULL`,
      [projectId],
    )
  ).rows[0].n;
}

/** The status-only fallback list. NO `blocked_on` AND NO `due_at` in this statement. */
export async function listFallbackTasks(
  db: Queryable,
  projectId: string,
  fallbackStatuses: readonly string[],
  limit: number,
): Promise<WaitingTaskRow[]> {
  return (
    await db.query(
      `SELECT id, title, description, status, priority, created_at
           FROM tasks
          WHERE project_id = $1 AND archived_at IS NULL
            AND status = ANY($2)
          ORDER BY created_at DESC, id DESC
          LIMIT $3`,
      [projectId, fallbackStatuses as string[], limit],
    )
  ).rows;
}

/** One query, two counts: the fallback population and how many of it are truly blocked_on=$4. */
export async function countFallbackPrecision(
  db: Queryable,
  projectId: string,
  openTaskStatuses: readonly string[],
  fallbackStatuses: readonly string[],
  blockedOn: string,
): Promise<{ fallback_population: number; truly_human: number }> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS fallback_population,
            count(*) FILTER (WHERE blocked_on = $4)::int AS truly_human
       FROM tasks
      WHERE project_id = $1 AND archived_at IS NULL
        AND status = ANY($2) AND status = ANY($3)`,
    [projectId, openTaskStatuses as string[], fallbackStatuses as string[], blockedOn],
  );
  return rows[0];
}

/** The DISTINCT live tags across this project's tasks and technical decisions. */
export async function listLiveTags(db: Queryable, projectId: string): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT DISTINCT tag FROM (
        SELECT unnest(tags) AS tag FROM tasks
         WHERE project_id = $1 AND archived_at IS NULL
        UNION ALL
        SELECT unnest(tags) AS tag FROM technical_decisions
         WHERE project_id = $1 AND archived_at IS NULL
     ) t`,
    [projectId],
  );
  return rows.map((r: { tag: string }) => r.tag);
}
