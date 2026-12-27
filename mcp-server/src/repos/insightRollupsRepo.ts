/**
 * insightRollupsRepo — the ONLY SQL home of the grouped counts project_insights reports for
 * technical decisions and tasks. Each function takes a REQUIRED Queryable first (no default, so
 * a unit of work cannot reach for the process pool by accident) and reads no env.
 *
 * Neither function catches: a query error propagates to the caller. An unreadable table must
 * surface as an error, never as an empty rollup a human would believe.
 */
import type { QueryResultRow } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

export interface DecisionRollupRow extends QueryResultRow {
  decision_type: string;
  impact_level: string;
  count: string;
}

export interface TaskRollupRow extends QueryResultRow {
  status: string;
  priority: string;
  count: string;
}

/** Soft-delete filter: archived rows are excluded unless the caller asks for them. */
function archivedClause(includeArchived: boolean): string {
  return includeArchived ? '' : ' AND archived_at IS NULL';
}

/** Decision counts grouped by (decision_type, impact_level) for one project. */
export async function countDecisionsByTypeAndImpact(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
): Promise<DecisionRollupRow[]> {
  const result = await q.query<DecisionRollupRow>(`
                SELECT
                    decision_type,
                    impact_level,
                    COUNT(*) as count
                FROM technical_decisions
                WHERE project_id = $1${archivedClause(includeArchived)}
                GROUP BY decision_type, impact_level
            `, [projectId]);
  return result.rows;
}

/** Task counts grouped by (status, priority) for one project. */
export async function countTasksByStatusAndPriority(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
): Promise<TaskRollupRow[]> {
  const result = await q.query<TaskRollupRow>(`
                SELECT
                    status,
                    priority,
                    COUNT(*) as count
                FROM tasks
                WHERE project_id = $1${archivedClause(includeArchived)}
                GROUP BY status, priority
            `, [projectId]);
  return result.rows;
}
