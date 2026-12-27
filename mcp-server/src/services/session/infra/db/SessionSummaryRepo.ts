/**
 * SessionSummaryRepo - Read-only queries over the v_session_summaries view for the REST
 * session list, detail and compare reads. Returns raw rows; request parsing and response
 * shaping stay in the controller.
 */

import { db } from '../../../../config/database.js';

/** Filters for a paged session-summary listing. Each is applied only when present. */
export interface SessionSummaryListFilters {
  projectId?: unknown;
  dateFrom?: unknown;
  dateTo?: unknown;
  tags?: string[];
  /** 'all' (or absent) means no status filter. */
  status?: unknown;
  agentType?: unknown;
  /** The raw hasGoal request value: 'true'/'TRUE' and 'false'/'FALSE' filter, anything else does not. */
  hasGoal?: unknown;
  minProductivity?: number;
  sortBy?: unknown;
  sortOrder?: unknown;
  limit: number;
  offset: number;
}

export interface SessionSummaryPage {
  rows: any[];
  /** The raw COUNT(*) value from Postgres (a string); the caller parses it. */
  totalCount: any;
}

const VALID_SORT_FIELDS = ['started_at', 'duration', 'productivity', 'loc'];

export const SessionSummaryRepo = {
  /**
   * One page of session summaries plus the unpaged count over the same WHERE.
   */
  async listSessionSummaries(filters: SessionSummaryListFilters): Promise<SessionSummaryPage> {
    const {
      projectId,
      dateFrom,
      dateTo,
      tags,
      status,
      agentType,
      hasGoal,
      minProductivity,
      sortBy = 'started_at',
      sortOrder = 'desc',
      limit,
      offset
    } = filters;

    // Build WHERE clauses dynamically
    const whereConditions: string[] = [];
    const queryParams: any[] = [];
    let paramIndex = 1;

    if (projectId) {
      whereConditions.push(`s.project_id = $${paramIndex++}`);
      queryParams.push(projectId);
    }

    if (dateFrom) {
      whereConditions.push(`s.started_at >= $${paramIndex++}`);
      queryParams.push(dateFrom);
    }

    if (dateTo) {
      whereConditions.push(`s.started_at <= $${paramIndex++}`);
      queryParams.push(dateTo);
    }

    if (tags && tags.length > 0) {
      whereConditions.push(`s.tags && $${paramIndex++}::text[]`);
      queryParams.push(tags);
    }

    if (status && status !== 'all') {
      whereConditions.push(`s.status = $${paramIndex++}`);
      queryParams.push(status);
    }

    if (agentType) {
      whereConditions.push(`s.agent_type = $${paramIndex++}`);
      queryParams.push(agentType);
    }

    const hasGoalString = String(hasGoal);
    if (hasGoalString === 'true' || hasGoalString === 'TRUE') {
      whereConditions.push(`s.session_goal IS NOT NULL`);
    } else if (hasGoalString === 'false' || hasGoalString === 'FALSE') {
      whereConditions.push(`s.session_goal IS NULL`);
    }

    if (minProductivity !== undefined) {
      whereConditions.push(`s.productivity_score >= $${paramIndex++}`);
      queryParams.push(minProductivity);
    }

    const whereClause = whereConditions.length > 0
      ? 'WHERE ' + whereConditions.join(' AND ')
      : '';

    // Validate sortBy
    const safeSortBy = VALID_SORT_FIELDS.includes(sortBy as string) ? sortBy : 'started_at';
    const safeSortOrder = sortOrder === 'asc' ? 'ASC' : 'DESC';

    // Build ORDER BY clause.
    //
    // TOTAL ORDER: every key below is non-unique — duration, productivity
    // and lines_net tie constantly (whole blocks of NULL/0), and this query is LIMIT/OFFSET
    // paged just below, so a partial order lets a page boundary repeat one session and drop
    // another. `s.id` is the PK: unique, stable under edits, already indexed. It is appended
    // to every branch rather than to one, because a tiebreaker that covers some sort modes
    // is a tiebreaker that fails on whichever mode the caller actually picked.
    const TIEBREAK = 's.id DESC';
    let orderByClause = '';
    if (safeSortBy === 'started_at') {
      orderByClause = `ORDER BY s.started_at ${safeSortOrder}, ${TIEBREAK}`;
    } else if (safeSortBy === 'duration') {
      orderByClause = `ORDER BY s.duration_minutes ${safeSortOrder}, ${TIEBREAK}`;
    } else if (safeSortBy === 'productivity') {
      orderByClause = `ORDER BY s.productivity_score ${safeSortOrder} NULLS LAST, ${TIEBREAK}`;
    } else if (safeSortBy === 'loc') {
      orderByClause = `ORDER BY s.lines_net ${safeSortOrder} NULLS LAST, ${TIEBREAK}`;
    }

    // Main query
    const query = `
        SELECT * FROM v_session_summaries s
        ${whereClause}
        ${orderByClause}
        LIMIT $${paramIndex++} OFFSET $${paramIndex++}
      `;

    queryParams.push(limit, offset);

    const result = await db.query(query, queryParams);

    // Get total count
    const countQuery = `
        SELECT COUNT(*) as count FROM v_session_summaries s
        ${whereClause}
      `;

    const countResult = await db.query(countQuery, queryParams.slice(0, -2));

    return { rows: result.rows, totalCount: countResult.rows[0].count };
  },

  /** One session summary by id, or null when no such (non-smoke) session. */
  async readSessionSummary(sessionId: string): Promise<any | null> {
    const result = await db.query(`
        SELECT * FROM v_session_summaries
        WHERE id = $1
      `, [sessionId]);
    return result.rows.length === 0 ? null : result.rows[0];
  },

  /** The summaries matching either id (zero to two rows, in database order). */
  async readSessionSummaryPair(sessionId1: string, sessionId2: string): Promise<any[]> {
    const result = await db.query(`
        SELECT * FROM v_session_summaries
        WHERE id IN ($1, $2)
      `, [sessionId1, sessionId2]);
    return result.rows;
  }
};
