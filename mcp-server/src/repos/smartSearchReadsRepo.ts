/**
 * smartSearchReadsRepo — SQL home of two smart_search reads (handlers/smartSearch.ts): the
 * time-window task activity read and the per-type context insights read. The handler keeps the
 * empty-id short circuit, the window object, the pool checkout (and its release in `finally`)
 * and the row mapping. Each reader takes a REQUIRED Queryable first (no default, so a unit of
 * work cannot reach for the process pool by accident). The SQL text and parameter order are
 * moved verbatim from the handler.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/**
 * For each task id: created-in-window flag, in-window noteLog entry count and in-window
 * informing-context count. One statement for the whole id list. Archived informing contexts do
 * not count — a search never returns them.
 */
export async function readTaskWindowActivity(
  db: Queryable,
  projectId: string,
  taskIds: readonly string[],
  windowStart: Date,
  windowEnd: Date,
  noteLogKey: string,
): Promise<any[]> {
  const r = await db.query(
    `SELECT t.id,
                    (t.created_at >= $3 AND t.created_at < $4) AS created_in,
                    (SELECT count(*)::int
                       FROM jsonb_array_elements(
                              CASE WHEN jsonb_typeof(t.metadata->$5::text) = 'array' THEN t.metadata->$5::text ELSE '[]'::jsonb END) n
                      WHERE (n->>'at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
                        AND (n->>'at')::timestamptz >= $3 AND (n->>'at')::timestamptz < $4) AS notes_in,
                    (SELECT count(DISTINCT c.id)::int
                       FROM links l JOIN contexts c ON c.id = l.from_id
                      WHERE l.to_id = t.id AND l.to_type = 'task' AND l.from_type = 'context'
                        AND l.edge_type = 'informs' AND c.archived_at IS NULL
                        AND c.created_at >= $3 AND c.created_at < $4) AS contexts_in
               FROM tasks t
              WHERE t.project_id = $1 AND t.id = ANY($2::uuid[])`,
    [projectId, taskIds, windowStart, windowEnd, noteLogKey],
  );
  return r.rows;
}

/**
 * Per-context-type count and mean relevance for a project. SOFT-DELETE: the DEFAULT is the safe
 * one (exclude archived), so a caller that forgets the argument gets the reconciling behaviour.
 */
export async function readContextInsightRows(
  db: Queryable,
  projectId: string,
  includeArchived: boolean = false,
): Promise<any[]> {
  const archivedFilter = includeArchived ? '' : ' AND archived_at IS NULL';
  const result = await db.query(`
                SELECT
                    context_type as type,
                    COUNT(*) as count,
                    AVG(relevance_score) as avg_relevance
                FROM contexts
                WHERE project_id = $1${archivedFilter}
                GROUP BY context_type
            `, [projectId]);
  return result.rows;
}
