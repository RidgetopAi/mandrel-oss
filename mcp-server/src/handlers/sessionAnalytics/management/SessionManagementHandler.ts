/**
 * Session Management Handler
 *
 * Provides session detail retrieval for the session view / status surfaces.
 *
 * NOTE (Phase 0 dead-code purge, the auditor review B1): the assignSessionToProject /
 * getSessionStatus / updateSessionDetails / createNewSession methods were DELETED — they
 * had zero production callers and createNewSession carried a second, drifted session-end
 * implementation (raw `ended_at=NOW()`, no status flip, no finalize) that was one refactor
 * away from being rewired. Only getSessionDetailsWithMeta remains (used by
 * session.routes.ts).
 */

import { db } from '../../../config/database.js';
import { readSessionDetailRows } from '../../../repos/sessionDetailRepo.js';
import { logger } from '../../../utils/logger.js';

export class SessionManagementHandler {
  /**
   * Get session details with title and description
   */
  static async getSessionDetailsWithMeta(sessionId: string): Promise<{
    success: boolean;
    session?: any;
    message: string;
  }> {
    try {
      logger.info(`🔍 Getting detailed session info for: ${sessionId.substring(0, 8)}...`);

      const rows = await readSessionDetailRows(db, sessionId);

      if (rows.length === 0) {
        return {
          success: false,
          message: `Session ${sessionId} not found`
        };
      }

      const session = rows[0];
      const duration = session.ended_at
        ? new Date(session.ended_at).getTime() - new Date(session.started_at).getTime()
        : Date.now() - new Date(session.started_at).getTime();

      return {
        success: true,
        session: {
          id: session.id,
          title: session.title,
          description: session.description,
          type: session.agent_type,
          started_at: session.started_at,
          ended_at: session.ended_at,
          updated_at: session.updated_at,
          project_id: session.project_id,
          project_name: session.project_name || 'No project assigned',
          context_summary: session.context_summary,
          // SR-2: the query already selects session_goal + tags but the
          // mapped object dropped them, so session_status / the Session View "Session
          // Goal" field never saw the goal a user set via session_start. Surface them
          // (no extra query — these columns are already fetched above).
          session_goal: session.session_goal,
          tags: session.tags,
          duration_minutes: Math.round(duration / 60000),
          contexts_created: parseInt(session.contexts_count),
          decisions_created: parseInt(session.decisions_count),
          input_tokens: parseInt(session.input_tokens) || 0,
          output_tokens: parseInt(session.output_tokens) || 0,
          total_tokens: parseInt(session.total_tokens) || 0,
          tasks_created: parseInt(session.tasks_count) || 0,
          tasks_updated: parseInt(session.tasks_updated) || 0,
          tasks_completed: parseInt(session.tasks_completed_count) || 0,
          contexts_created_tracked: parseInt(session.contexts_created) || 0,
          metadata: session.metadata || {}
        },
        message: `Session details retrieved successfully`
      };

    } catch (error) {
      logger.error('❌ Session details error', error as Error);
      return {
        success: false,
        message: error instanceof Error ? error.message : 'Failed to get session details'
      };
    }
  }
}
