/**
 * tagSpellingRepo — the ONLY SQL home of the write-time tag spelling check's two statements:
 * the project's live tag spellings with counts, and a task's project id. Every function takes a
 * REQUIRED Queryable first (no default, so a caller cannot reach for the process pool by
 * accident) and reads no env. The SQL below is moved VERBATIM from
 * services/tagSpellingWriteCheck.ts; the collision rule, flags and never-throws contract stay
 * in the service.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/**
 * THE PROJECT'S EXISTING TAG SPELLINGS, WITH COUNTS.
 *
 * One query, and it counts rather than merely listing, because "which spelling does this
 * project already use" is the whole basis for the suggestion and a DISTINCT list cannot
 * answer it. Both arms exclude archived rows: a spelling nobody can reach is not live.
 */
export async function countProjectTagSpellings(
  db: Queryable,
  projectId: string,
): Promise<{ tag: string; count: number }[]> {
  const { rows } = await db.query(
    `SELECT tag, count(*)::int AS count FROM (
        SELECT unnest(tags) AS tag FROM tasks
         WHERE project_id = $1 AND archived_at IS NULL
        UNION ALL
        SELECT unnest(tags) AS tag FROM technical_decisions
         WHERE project_id = $1 AND archived_at IS NULL
     ) t
     GROUP BY tag`,
    [projectId],
  );
  return rows.map((r: { tag: string; count: number }) => ({ tag: r.tag, count: r.count }));
}

/**
 * The project a task belongs to, or undefined when the task does not exist.
 *
 * SOFT-DELETE-EXEMPT: this resolves a row's own project from its id; it is a lookup of a
 * fact about the row, not a report, so archived tasks resolve too.
 */
export async function readTaskProjectId(
  db: Queryable,
  taskId: string,
): Promise<string | undefined> {
  const { rows } = await db.query(
    'SELECT project_id::text AS project_id FROM tasks WHERE id = $1',
    [taskId],
  );
  if (rows.length === 0) return undefined;
  return rows[0].project_id;
}
