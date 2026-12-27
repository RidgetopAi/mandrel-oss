/**
 * briefingTasksRepo — the two open-task reads behind the project briefing: the page of open
 * tasks that carry no excluded tag, and the unbounded count of the open tasks that do.
 *
 * ONE predicate, TWO readers: both match a task's tags against the exact excluded tags and
 * the `<tag>:%` prefix patterns, so the disclosed excluded count cannot drift from the filter
 * that produced the page.
 *
 * Every function takes a REQUIRED Queryable first, so a caller cannot reach this file's SQL
 * on an ambient pool by omission; nothing here reads the environment.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** What the two reads share: the project, the open statuses, and the excluded-tag vocabulary. */
export interface BriefingTaskFilter {
  projectId: string;
  openStatuses: readonly string[];
  excludedTags: readonly string[];
  /** LIKE patterns derived from the excluded tags (`<tag>:%`). */
  excludedPatterns: readonly string[];
}

/** The open page, newest first, minus the excluded-tag tasks. */
export async function selectOpenBriefingTaskRows(
  q: Queryable,
  filter: BriefingTaskFilter,
  max: number,
): Promise<any[]> {
  const res = await q.query(
    // `tags` joins the projection for P5.1's full-prose gate — the record's own vocabulary,
    // read once here rather than re-queried per slot.
    `SELECT id, title, description, status, priority, tags, metadata, created_at
         FROM tasks
        WHERE project_id = $1 AND archived_at IS NULL AND status = ANY($2)
          AND NOT EXISTS (
                SELECT 1 FROM unnest(tags) tag
                 WHERE tag = ANY($4) OR tag LIKE ANY($5)
              )
        ORDER BY created_at DESC, id DESC
        LIMIT $3`,
    [filter.projectId, filter.openStatuses as string[], max,
     filter.excludedTags as string[], filter.excludedPatterns as string[]],
  );
  return res.rows;
}

/** The excluded population, counted UNBOUNDED (no LIMIT): a disclosure, not a fetch-bounded floor. */
export async function countExcludedBriefingTasks(
  q: Queryable,
  filter: BriefingTaskFilter,
): Promise<number> {
  const res = await q.query(
    `SELECT count(*)::int AS n
         FROM tasks
        WHERE project_id = $1 AND archived_at IS NULL AND status = ANY($2)
          AND EXISTS (
                SELECT 1 FROM unnest(tags) tag
                 WHERE tag = ANY($3) OR tag LIKE ANY($4)
              )`,
    [filter.projectId, filter.openStatuses as string[],
     filter.excludedTags as string[], filter.excludedPatterns as string[]],
  );
  return res.rows[0].n;
}
