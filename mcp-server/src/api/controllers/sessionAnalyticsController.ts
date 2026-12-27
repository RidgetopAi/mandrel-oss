/**
 * Session Analytics Controller
 * Business logic extracted from MCP handlers for REST API
 * Part of MCP → REST migration (Phase 2D/2E, Phase 3)
 */

import { Request, Response } from 'express';
import { SessionManagementHandler } from '../../handlers/sessionAnalytics.js';
import { SessionTracker } from '../../services/session/SessionTracker.js';
import { SessionSummaryRepo } from '../../services/session/infra/db/index.js';
import { formatSessionsList, formatSessionStats, formatSessionComparison } from '../../utils/sessionFormatters.js';
import { logger } from '../../utils/logger.js';
import { isValidUuid } from '../../utils/uuid.js';
import type { SessionActivity } from '../../types/session.js';

/**
 * Format-check a session id at the REST boundary. Returns true and writes a
 * clean 404 if the id is not a syntactically valid UUID, so a malformed id
 * (e.g. `session_voiceitt-bridge`) never reaches a Postgres uuid column and
 * throws `invalid input syntax for type uuid` (an unhandled 500). 404 (not 400)
 * because at this REST surface a non-UUID `:sessionId` simply cannot identify
 * any session — it is "not found", not a malformed *request body*.
 */
function rejectInvalidSessionId(res: Response, sessionId: string): boolean {
  if (isValidUuid(sessionId)) return false;
  res.status(404).json({
    success: false,
    error: 'Session not found'
  });
  return true;
}

/**
 * Normalize an Express request value (route param or query param) to a plain
 * string. In @types/express 5.x, `req.params[x]` is typed `string | string[]`
 * and `req.query[x]` is `string | string[] | ParsedQs | ParsedQs[] | undefined`.
 * These endpoints only ever expect single scalar values, so collapse arrays to
 * their first element and coerce anything else to a string (empty when absent).
 */
function asStr(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length > 0 ? asStr(value[0]) : '';
  }
  if (value === undefined || value === null) {
    return '';
  }
  return String(value);
}

/**
 * Session Analytics Controller
 * Provides REST API endpoints for session tracking and analytics
 */
/** One activity row in the structured read model. Loop-written rows carry the link fields. */
export function toActivityItem(row: SessionActivity) {
  const d = (row.activity_data ?? {}) as Record<string, unknown>;
  return {
    id: row.id,
    kind: row.activity_type,
    occurredAt: new Date(row.occurred_at).toISOString(),
    detail: typeof d.detail === 'string' ? d.detail : null,
    taskId: typeof d.taskId === 'string' ? d.taskId : null,
    onBehalfOf: typeof d.onBehalfOf === 'string' ? d.onBehalfOf : null,
    recordedBy: typeof d.recordedBy === 'string' ? d.recordedBy : null,
    toSessionId: row.to_session_id ?? null,
    source: typeof d.source === 'string' ? d.source : null,
  };
}

export class SessionAnalyticsController {
  /**
   * Get session activities
   * GET /api/v2/sessions/:sessionId/activities?type=&limit=
   */
  async getActivities(req: Request, res: Response): Promise<void> {
    try {
      const sessionId = asStr(req.params.sessionId);
      if (rejectInvalidSessionId(res, sessionId)) return;
      const activityType = req.query.type as string | undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 100;

      if (!sessionId) {
        res.status(400).json({
          success: false,
          error: 'sessionId is required'
        });
        return;
      }

      const result = await SessionManagementHandler.getSessionActivitiesHandler(
        sessionId,
        activityType,
        limit
      );

      // Extract text from MCP response format
      const textContent = result.content[0].text;

      // Structured read model: the same rows, with the loop-written link fields
      // (kind, detail, taskId, onBehalfOf, recordedBy, toSessionId) so the UI can render
      // "<- assigned by picker" without parsing the text blob. ADDITIVE: `activities` (text) is
      // unchanged for existing consumers.
      const rows = await SessionTracker.getSessionActivities(sessionId, activityType, limit);
      const items = rows.map(toActivityItem);

      res.json({
        success: true,
        data: {
          sessionId,
          activities: textContent,
          items
        }
      });
    } catch (error) {
      const err = error as Error;
      logger.error('Failed to get activities', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Unknown error'
      });
    }
  }

  /**
   * Get session files
   * GET /api/v2/sessions/:sessionId/files
   */
  async getFiles(req: Request, res: Response): Promise<void> {
    try {
      const sessionId = asStr(req.params.sessionId);
      if (rejectInvalidSessionId(res, sessionId)) return;

      if (!sessionId) {
        res.status(400).json({
          success: false,
          error: 'sessionId is required'
        });
        return;
      }

      // Get files array directly from SessionTracker (not MCP handler)
      const files = await SessionTracker.getSessionFiles(sessionId);

      // Map field names to match frontend SessionFile interface
      const mappedFiles = files.map(file => ({
        id: file.id,
        session_id: file.session_id,
        file_path: file.file_path,
        lines_added: file.lines_added,
        lines_deleted: file.lines_deleted,
        source: file.source,
        first_modified_at: file.first_modified,
        last_modified_at: file.last_modified
      }));

      res.json({
        success: true,
        data: {
          sessionId,
          files: mappedFiles
        }
      });
    } catch (error) {
      const err = error as Error;
      logger.error('Failed to get files', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Unknown error'
      });
    }
  }

  /**
   * List sessions with filters
   * GET /api/v2/sessions?projectId=&dateFrom=&dateTo=...
   */
  async listSessions(req: Request, res: Response): Promise<void> {
    try {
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
        limit = 25,
        offset = 0
      } = req.query;

      // Parse tags if provided as comma-separated string
      let parsedTags: string[] | undefined;
      if (tags) {
        parsedTags = typeof tags === 'string' ? tags.split(',') : (tags as string[]);
      }

      const { rows, totalCount: rawCount } = await SessionSummaryRepo.listSessionSummaries({
        projectId,
        dateFrom,
        dateTo,
        tags: parsedTags,
        status,
        agentType,
        hasGoal,
        minProductivity: minProductivity !== undefined ? Number(minProductivity) : undefined,
        sortBy,
        sortOrder,
        limit: Number(limit),
        offset: Number(offset)
      });
      const totalCount = parseInt(rawCount);

      // Format output
      const formattedOutput = formatSessionsList(
        rows,
        totalCount,
        {
          projectId,
          dateFrom,
          dateTo,
          tags: parsedTags,
          status,
          agentType,
          hasGoal,
          minProductivity,
          sortBy,
          sortOrder
        },
        Number(limit),
        Number(offset)
      );

      res.json({
        success: true,
        data: {
          sessions: rows,
          totalCount,
          limit: Number(limit),
          offset: Number(offset),
          formatted: formattedOutput
        }
      });
    } catch (error) {
      const err = error as Error;
      logger.error('Failed to list sessions', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Unknown error'
      });
    }
  }

  /**
   * Get session detail by ID
   * GET /api/v2/sessions/:sessionId
   */
  async getSessionDetail(req: Request, res: Response): Promise<void> {
    try {
      const sessionId = asStr(req.params.sessionId);
      if (rejectInvalidSessionId(res, sessionId)) return;

      if (!sessionId) {
        res.status(400).json({
          success: false,
          error: 'sessionId is required'
        });
        return;
      }

      const session = await SessionSummaryRepo.readSessionSummary(sessionId);

      if (!session) {
        res.status(404).json({
          success: false,
          error: 'Session not found'
        });
        return;
      }

      res.json({
        success: true,
        data: {
          session
        }
      });
    } catch (error) {
      const err = error as Error;
      logger.error('Failed to get session detail', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Unknown error'
      });
    }
  }

  /**
   * Get session statistics
   * GET /api/v2/sessions/stats?projectId=&period=&groupBy=&phase2Only=
   */
  async getStats(req: Request, res: Response): Promise<void> {
    try {
      const {
        projectId,
        period = 'all',
        groupBy = 'none',
        phase2Only = false
      } = req.query;

      // Get enhanced stats
      const stats = await SessionTracker.getSessionStatsEnhanced({
        projectId: projectId as string | undefined,
        period: (period as string) as 'day' | 'week' | 'month' | 'all' | undefined,
        groupBy: (groupBy as string) as 'project' | 'agent' | 'tag' | 'none' | undefined,
        phase2Only: String(phase2Only) === 'true' || String(phase2Only) === 'TRUE'
      });

      // Format output
      const formattedOutput = formatSessionStats(stats, {
        projectId,
        period,
        groupBy,
        phase2Only
      });

      res.json({
        success: true,
        data: {
          stats,
          formatted: formattedOutput
        }
      });
    } catch (error) {
      const err = error as Error;
      logger.error('Failed to get session stats', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Unknown error'
      });
    }
  }

  /**
   * Compare two sessions
   * GET /api/v2/sessions/compare?sessionId1=&sessionId2=
   */
  async compareSessions(req: Request, res: Response): Promise<void> {
    try {
      const sessionId1 = asStr(req.query.sessionId1);
      const sessionId2 = asStr(req.query.sessionId2);

      if (!sessionId1 || !sessionId2) {
        res.status(400).json({
          success: false,
          error: 'Both sessionId1 and sessionId2 are required'
        });
        return;
      }

      // Format-check both ids before they reach the uuid column. A malformed id
      // would otherwise make Postgres throw `invalid input syntax for type uuid`
      // (an unhandled 500). A non-UUID id cannot identify any session → 404.
      if (!isValidUuid(sessionId1) || !isValidUuid(sessionId2)) {
        res.status(404).json({
          success: false,
          error: 'One or both sessions not found'
        });
        return;
      }

      // Fetch both sessions
      const rows = await SessionSummaryRepo.readSessionSummaryPair(sessionId1, sessionId2);

      if (rows.length !== 2) {
        res.status(404).json({
          success: false,
          error: `One or both sessions not found. Session 1: ${sessionId1}, Session 2: ${sessionId2}`
        });
        return;
      }

      // Find which is which
      const session1 = rows.find((r: any) => r.id === sessionId1);
      const session2 = rows.find((r: any) => r.id === sessionId2);

      if (!session1 || !session2) {
        res.status(404).json({
          success: false,
          error: 'Sessions not found'
        });
        return;
      }

      // Format output
      const formattedOutput = formatSessionComparison(session1, session2);

      res.json({
        success: true,
        data: {
          session1,
          session2,
          formatted: formattedOutput
        }
      });
    } catch (error) {
      const err = error as Error;
      logger.error('Failed to compare sessions', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Unknown error'
      });
    }
  }

  /**
   * Get active session
   * GET /api/v2/sessions/active
   */
  async getActiveSession(_req: Request, res: Response): Promise<void> {
    try {
      logger.debug('Getting active session');

      const { SessionAnalyticsHandler } = await import('../../handlers/sessionAnalytics.js');
      const result = await SessionAnalyticsHandler.getActiveSession();

      if (!result.success) {
        // No active session is not an error, return 200 with null data
        res.json({
          success: true,
          data: null,
          message: 'No active session found'
        });
        return;
      }

      logger.debug(`Active session: ${result.data?.session_id?.substring(0, 8)}...`);

      res.json({
        success: true,
        data: result.data,
        message: 'Active session retrieved'
      });
    } catch (error) {
      const err = error as Error;
      logger.error('Failed to get active session', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Unknown error'
      });
    }
  }
}
