/**
 * sessionDetailRepo — the ONLY SQL home of the session detail read (W3.3). Takes a REQUIRED
 * Queryable first (no default) and reads no env. Moved out of the session management handler:
 * same columns, order, aliases, subqueries, join and WHERE; only the SQL's own comment lines
 * are dropped, and their meaning is kept here instead:
 *
 * - tasks_updated has no child table (an update leaves no per-session row), so it stays a
 *   counter column, correct because the incrementing choke point is its only writer.
 * - s.contexts_created is still selected, but ONLY to be reported separately as
 *   contexts_created_tracked (the raw counter, for debugging counter drift). It must never be
 *   the value a caller sees as "contexts in this session".
 * - Task counts were once read from denormalized counter columns that finish zeroed on every
 *   session end, so they are derived from the child table like contexts and decisions.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The session row plus project name and the four derived child counts (no declared row type). */
export async function readSessionDetailRows(q: Queryable, sessionId: string): Promise<any[]> {
  return (
    await q.query(
      `
        SELECT
          s.id,
          s.title,
          s.description,
          s.agent_type,
          s.started_at,
          s.ended_at,
          s.project_id,
          s.context_summary,
          s.updated_at,
          s.metadata,
          s.input_tokens,
          s.output_tokens,
          s.total_tokens,
          s.tasks_updated,
          s.contexts_created,
          s.session_goal,
          s.tags,
          s.lines_added,
          s.lines_deleted,
          s.lines_net,
          s.productivity_score,
          s.ai_model,
          s.files_modified_count,
          s.activity_count,
          p.name as project_name,
          COALESCE((SELECT COUNT(*) FROM contexts c WHERE c.session_id = s.id
                                                    AND c.archived_at IS NULL), 0) as contexts_count,
          COALESCE((SELECT COUNT(*) FROM technical_decisions td WHERE td.session_id = s.id
                                                                AND td.archived_at IS NULL), 0) as decisions_count,
          COALESCE((SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id
                                                 AND t.archived_at IS NULL), 0) as tasks_count,
          COALESCE((SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id
                                                 AND t.archived_at IS NULL AND t.status = 'completed'), 0) as tasks_completed_count
        FROM sessions s
        LEFT JOIN projects p ON s.project_id = p.id
        WHERE s.id = $1
      `,
      [sessionId],
    )
  ).rows;
}
