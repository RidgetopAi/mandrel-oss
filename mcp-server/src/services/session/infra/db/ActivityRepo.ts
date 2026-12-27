/**
 * ActivityRepo - Database operations for session_activities table
 */

import { db } from '../../../../config/database.js';
import type { Queryable } from '../../../../infra/db/unitOfWork.js';
import { logger } from '../../../../utils/logger.js';
import type { SessionActivity } from '../../../../types/session.js';

export const ActivityRepo = {
  /**
   * Insert a new activity record
   */
  async insert(
    sessionId: string,
    activityType: string,
    activityData: Record<string, any> = {}
  ): Promise<string | null> {
    try {
      const sql = `
        INSERT INTO session_activities (
          session_id, activity_type, activity_data, occurred_at
        ) VALUES ($1, $2, $3, NOW())
        RETURNING id
      `;

      const result = await db.query(sql, [sessionId, activityType, JSON.stringify(activityData)]);
      return result.rows[0]?.id || null;

    } catch (error) {
      logger.error('Failed to insert activity', error instanceof Error ? error : new Error('Unknown error'), {
        component: 'ActivityRepo',
        operation: 'insert',
        metadata: { sessionId, activityType }
      });
      return null;
    }
  },

  /**
   * Insert a loop-written session activity — `kind` is the activity_type,
   * detail/taskId/onBehalfOf ride in activity_data, and `toSessionId` is the declared link
   * column. Unlike insert() this THROWS on DB failure (a swallowed failure would read as
   * "recorded" to the caller) and is guarded in SQL on the owning session still being OPEN, so
   * a session ended between the handler's check and this write cannot receive a row.
   * Returns the new row, or null when the session is ended / absent (nothing written).
   */
  async insertLinked(params: {
    sessionId: string;
    kind: string;
    data: Record<string, unknown>;
    toSessionId?: string | null;
  }, q: Queryable = db): Promise<{ id: number; occurredAt: Date } | null> {
    const result = await q.query(
      `INSERT INTO session_activities (session_id, activity_type, activity_data, to_session_id, occurred_at)
       SELECT s.id, $2, $3::jsonb, $4::uuid, NOW()
       FROM sessions s
       WHERE s.id = $1 AND s.ended_at IS NULL
       RETURNING id, occurred_at`,
      [params.sessionId, params.kind, JSON.stringify(params.data), params.toSessionId ?? null]
    );
    return result.rows[0] ? { id: result.rows[0].id, occurredAt: result.rows[0].occurred_at } : null;
  },

  /**
   * Get activities for a session with optional type filtering
   */
  async listBySession(
    sessionId: string,
    activityType?: string,
    limit: number = 100
  ): Promise<SessionActivity[]> {
    try {
      const sql = activityType
        ? `SELECT id, session_id, activity_type, activity_data, to_session_id, occurred_at, created_at
           FROM session_activities
           WHERE session_id = $1 AND activity_type = $2
           ORDER BY occurred_at DESC
           LIMIT $3`
        : `SELECT id, session_id, activity_type, activity_data, to_session_id, occurred_at, created_at
           FROM session_activities
           WHERE session_id = $1
           ORDER BY occurred_at DESC
           LIMIT $2`;

      const params = activityType
        ? [sessionId, activityType, limit]
        : [sessionId, limit];

      const result = await db.query(sql, params);

      return result.rows.map(row => ({
        id: row.id,
        session_id: row.session_id,
        activity_type: row.activity_type,
        activity_data: row.activity_data,
        to_session_id: row.to_session_id ?? null,
        occurred_at: row.occurred_at,
        created_at: row.created_at
      }));

    } catch (error) {
      logger.error('Failed to list activities', error instanceof Error ? error : new Error('Unknown error'), {
        component: 'ActivityRepo',
        operation: 'listBySession',
        metadata: { sessionId }
      });
      return [];
    }
  },

  /**
   * Count activities for a session
   */
  async countBySession(sessionId: string): Promise<number> {
    try {
      const result = await db.query(
        'SELECT COUNT(*) as count FROM session_activities WHERE session_id = $1',
        [sessionId]
      );
      return parseInt(result.rows[0].count) || 0;
    } catch (error) {
      logger.error('Failed to count activities', error instanceof Error ? error : new Error('Unknown error'), {
        component: 'ActivityRepo',
        operation: 'countBySession',
        metadata: { sessionId }
      });
      return 0;
    }
  }
};
