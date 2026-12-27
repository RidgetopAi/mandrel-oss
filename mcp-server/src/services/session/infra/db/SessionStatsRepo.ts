/**
 * SessionStatsRepo - Read-only statistics queries over sessions, analytics_events,
 * session_files and v_session_summaries. Returns raw database values; parsing and
 * arithmetic stay in SessionStatsService.
 */

import { db } from '../../../../config/database.js';
import { DEPLOY_SMOKE_AGENT_TYPE } from '../../types.js';

export interface SessionStatsRaw {
  total: any;
  avgDuration: any;
  completed: any;
  sessionsByDay: Array<{ date: any; count: any }>;
  avgProductivity: any;
}

export interface SessionFileSummaryRow {
  file_path: string;
  lines_added: number;
  lines_deleted: number;
}

export interface EnhancedSessionStatsRaw {
  overall: Record<string, any>;
  topTags: string[];
}

export const SessionStatsRepo = {
  /**
   * Aggregate analytics for sessions (optionally one project), deploy-smoke excluded.
   */
  async readSessionStats(projectId?: string): Promise<SessionStatsRaw> {
    const projectFilter = projectId ? 'AND project_id = $1' : '';
    const params = projectId ? [projectId] : [];

    // Exclude deploy-smoke litter sessions so these analytics_events read paths
    // can't leak smoke if ever routed.
    // NULL agent_type rows are intentionally KEPT (the subquery only matches the
    // explicit marker). Constant single-sourced from session/types.ts.
    const excludeSmoke = `
        AND session_id NOT IN (
          SELECT id FROM sessions WHERE agent_type = '${DEPLOY_SMOKE_AGENT_TYPE}'
        )`;

    // Get total sessions count
    const totalSessionsSql = `
        SELECT COUNT(DISTINCT session_id) as total
        FROM analytics_events
        WHERE event_type = 'session_start' ${projectFilter} ${excludeSmoke}
      `;

    const totalResult = await db.query(totalSessionsSql, params);

    // Get average duration for completed sessions
    const avgDurationSql = `
        SELECT AVG(duration_ms) as avg_duration
        FROM analytics_events
        WHERE event_type = 'session_end' ${projectFilter} ${excludeSmoke}
      `;

    const avgResult = await db.query(avgDurationSql, params);

    // Sessions that recorded at least one non-lifecycle event (retention numerator)
    const completedSessionsSql = `
        SELECT COUNT(DISTINCT ae1.session_id) as completed
        FROM analytics_events ae1
        WHERE ae1.event_type = 'session_start' ${projectFilter}
        AND ae1.session_id NOT IN (
          SELECT id FROM sessions WHERE agent_type = '${DEPLOY_SMOKE_AGENT_TYPE}'
        )
        AND EXISTS (
          SELECT 1 FROM analytics_events ae2 
          WHERE ae2.session_id = ae1.session_id
          AND ae2.event_type NOT IN ('session_start', 'session_end')
        )
      `;

    const completedResult = await db.query(completedSessionsSql, params);

    // Get sessions by day for last 30 days
    const sessionsByDaySql = `
        SELECT 
          DATE(timestamp) as date,
          COUNT(DISTINCT session_id) as count
        FROM analytics_events
        WHERE event_type = 'session_start'
        AND timestamp >= NOW() - INTERVAL '30 days'
        ${projectFilter} ${excludeSmoke}
        GROUP BY DATE(timestamp)
        ORDER BY date DESC
      `;

    const dayResult = await db.query(sessionsByDaySql, params);

    // Overall productivity score
    const productivitySql = `
        SELECT AVG(productivity_score) as avg_productivity
        FROM sessions
        WHERE ended_at IS NOT NULL ${projectFilter}
          -- Exclude deploy-smoke litter sessions.
          AND agent_type IS DISTINCT FROM '${DEPLOY_SMOKE_AGENT_TYPE}'
      `;

    const productivityResult = await db.query(productivitySql, params);

    return {
      total: totalResult.rows[0].total,
      avgDuration: avgResult.rows[0].avg_duration,
      completed: completedResult.rows[0].completed,
      sessionsByDay: dayResult.rows.map((row: any) => ({ date: row.date, count: row.count })),
      avgProductivity: productivityResult.rows[0].avg_productivity
    };
  },

  /**
   * One row of v_session_summaries, or null when the session does not exist.
   */
  async readSessionSummary(sessionId: string): Promise<any | null> {
    const sessionResult = await db.query(`
        SELECT * FROM v_session_summaries WHERE id = $1
      `, [sessionId]);

    if (sessionResult.rows.length === 0) {
      return null;
    }
    return sessionResult.rows[0];
  },

  /**
   * The three most-changed files of a session.
   */
  async readTopFiles(sessionId: string): Promise<SessionFileSummaryRow[]> {
    const filesResult = await db.query(`
        SELECT file_path, lines_added, lines_deleted
        FROM session_files
        WHERE session_id = $1
        ORDER BY (lines_added + lines_deleted) DESC
        LIMIT 3
      `, [sessionId]);
    return filesResult.rows;
  },

  /**
   * Overall roll-up and top tags. dateParam, when set, is pushed as the last bound
   * parameter and the date filter references it by that bound position ($1 without a
   * projectId, $2 with one).
   */
  async readEnhancedSessionStats(opts: {
    projectId?: string;
    dateParam: Date | null;
    phase2Only: boolean;
  }): Promise<EnhancedSessionStatsRaw> {
    const { projectId, dateParam, phase2Only } = opts;
    const phase2Filter = phase2Only ? 'AND s.productivity_score IS NOT NULL' : '';

    const params: any[] = [];
    if (projectId) params.push(projectId);
    if (dateParam) params.push(dateParam);
    const dateFilter = dateParam ? `AND s.started_at >= $${params.length}` : '';

    // Overall stats
    const overallStatsSQL = `
        SELECT
          COUNT(*) as total_sessions,
          ROUND(AVG(EXTRACT(EPOCH FROM (COALESCE(s.ended_at, NOW()) - s.started_at)) / 60)::numeric, 2) as avg_duration,
          ROUND(AVG(s.productivity_score)::numeric, 2) as avg_productivity,
          -- Task/context totals come from the CHILD TABLES, not the denormalized
          -- s.tasks_created / s.contexts_created columns, which finish() zeroed on
          -- every session end. Correlated subqueries per row rather
          -- than JOINs: two LEFT JOINs under one aggregate fan out cartesian-style and
          -- inflate BOTH counts.
          SUM((SELECT COUNT(*) FROM tasks t    WHERE t.session_id = s.id
                                               AND t.archived_at IS NULL)) as total_tasks_created,
          SUM((SELECT COUNT(*) FROM tasks t    WHERE t.session_id = s.id
                                               AND t.archived_at IS NULL
                                                 AND t.status = 'completed')) as total_tasks_completed,
          SUM((SELECT COUNT(*) FROM contexts c WHERE c.session_id = s.id
                                               AND c.archived_at IS NULL)) as total_contexts_created,
          SUM(COALESCE(s.lines_added, 0)) as total_loc_added,
          SUM(COALESCE(s.lines_deleted, 0)) as total_loc_deleted,
          SUM(COALESCE(s.lines_net, 0)) as total_net_loc,
          -- Tokens have NO child table and are therefore not recomputable — this column
          -- is the only durable record. Sessions zeroed by the pre-fix finish() have
          -- lost their token history permanently; no backfill exists (spec section 9).
          SUM(COALESCE(s.total_tokens, 0)) as total_tokens
        FROM sessions s
        WHERE ${projectId ? `s.project_id = $1` : 'TRUE'}
          ${dateFilter}
          ${phase2Filter}
          -- Exclude deploy-smoke litter sessions.
          AND s.agent_type IS DISTINCT FROM '${DEPLOY_SMOKE_AGENT_TYPE}'
      `;

    const overallResult = await db.query(overallStatsSQL, params);

    // Top tags query
    const topTagsSQL = `
        SELECT tag
        FROM sessions s, UNNEST(s.tags) as tag
        WHERE s.tags IS NOT NULL AND array_length(s.tags, 1) > 0
          ${projectId ? `AND s.project_id = $1` : ''}
          ${dateFilter.replace('s.started_at', 'started_at')}
          ${phase2Filter.replace('s.productivity_score', 'productivity_score')}
          -- Exclude deploy-smoke litter sessions.
          AND s.agent_type IS DISTINCT FROM '${DEPLOY_SMOKE_AGENT_TYPE}'
        GROUP BY tag
        ORDER BY COUNT(*) DESC
        LIMIT 10
      `;
    const topTagsResult = await db.query(topTagsSQL, params);

    return {
      overall: overallResult.rows[0],
      topTags: topTagsResult.rows.map((r: any) => r.tag)
    };
  }
};
