/**
 * SessionStatsService - Domain service for session statistics and analytics
 */

import { logger } from '../../../../utils/logger.js';
import { SessionRepo, ActivityRepo, SessionStatsRepo } from '../../infra/db/index.js';
import { calculateBasicProductivity, calculateWeightedProductivity } from '../productivity/index.js';
import type { SessionStats } from '../../types.js';

export const SessionStatsService = {
  /**
   * Get session statistics for analytics
   */
  async getSessionStats(projectId?: string): Promise<SessionStats> {
    try {
      const raw = await SessionStatsRepo.readSessionStats(projectId);

      const totalSessions = parseInt(raw.total) || 0;
      const avgDuration = parseInt(raw.avgDuration) || 0;
      const completedSessions = parseInt(raw.completed) || 0;
      const retentionRate = totalSessions > 0 ? Math.round((completedSessions / totalSessions) * 100) / 100 : 0;
      const sessionsByDay = raw.sessionsByDay.map((row) => ({
        date: row.date,
        count: parseInt(row.count)
      }));
      const productivityScore = Math.round((parseFloat(raw.avgProductivity) || 0) * 100) / 100;

      return {
        totalSessions,
        avgDuration,
        productivityScore,
        retentionRate,
        sessionsByDay
      };

    } catch (error) {
      logger.error('❌ Failed to get session stats', error as Error);
      throw error;
    }
  },

  /**
   * Calculate productivity score using configurable formula
   */
  async calculateProductivityScore(
    sessionId: string,
    configName: string = 'default'
  ): Promise<number> {
    try {
      const weights = await SessionRepo.getProductivityConfig(configName);

      if (!weights) {
        logger.warn(`Productivity config '${configName}' not found, using fallback calculation`, {
          component: 'SessionStatsService',
          operation: 'calculateProductivityScore'
        });
        return this.calculateProductivity(sessionId);
      }

      const sessionData = await SessionRepo.getSessionData(sessionId);
      if (!sessionData) {
        logger.warn(`Session ${sessionId} not found for productivity calculation`, {
          component: 'SessionStatsService',
          operation: 'calculateProductivityScore'
        });
        return 0;
      }

      const score = calculateWeightedProductivity(sessionData, weights);

      // Update session with calculated score
      await SessionRepo.updateProductivityScore(sessionId, score);

      logger.debug(`Productivity score calculated: ${score}`, {
        component: 'SessionStatsService',
        operation: 'calculateProductivityScore',
        metadata: { sessionId: sessionId.substring(0, 8), configName, score }
      });

      return score;

    } catch (error) {
      logger.error('Failed to calculate productivity score', error instanceof Error ? error : new Error('Unknown error'), {
        component: 'SessionStatsService',
        operation: 'calculateProductivityScore',
        metadata: { sessionId }
      });
      return 0;
    }
  },

  /**
   * Calculate basic productivity
   */
  async calculateProductivity(sessionId: string): Promise<number> {
    try {
      const sessionData = await SessionRepo.getSessionData(sessionId);

      if (!sessionData) {
        return 0;
      }

      const productivity = calculateBasicProductivity(sessionData);

      logger.info(`📊 Session ${sessionId.substring(0, 8)}... productivity: ${productivity.toFixed(2)}`);
      return productivity;

    } catch (error) {
      logger.error('❌ Failed to calculate productivity', error as Error);
      return 0;
    }
  },

  /**
   * Generate comprehensive session summary
   */
  async generateSessionSummary(sessionId: string): Promise<string> {
    try {
      const session = await SessionStatsRepo.readSessionSummary(sessionId);

      if (!session) {
        return `❌ Session not found: ${sessionId}`;
      }

      const activities = await ActivityRepo.listBySession(sessionId, undefined, 5);
      const topFiles = await SessionStatsRepo.readTopFiles(sessionId);

      const decisionsCount = await SessionRepo.countDecisions(sessionId);

      const { formatSessionSummary } = await import('../../../../utils/sessionFormatters.js');
      return formatSessionSummary(session, activities, topFiles, decisionsCount);

    } catch (error) {
      logger.error('Failed to generate session summary', error instanceof Error ? error : new Error('Unknown error'), {
        component: 'SessionStatsService',
        operation: 'generateSessionSummary',
        metadata: { sessionId }
      });
      throw error;
    }
  },

  /**
   * Get enhanced session statistics with grouping
   */
  async getSessionStatsEnhanced(options: {
    projectId?: string;
    period?: 'day' | 'week' | 'month' | 'all';
    groupBy?: 'project' | 'agent' | 'tag' | 'none';
    phase2Only?: boolean;
  } = {}): Promise<any> {
    try {
      const { projectId, period = 'all', groupBy: _groupBy = 'none', phase2Only = false } = options;

      // Calculate date filter
      let dateParam: Date | null = null;
      if (period === 'day') {
        dateParam = new Date(Date.now() - 24 * 60 * 60 * 1000);
      } else if (period === 'week') {
        dateParam = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      } else if (period === 'month') {
        dateParam = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      }

      const { overall, topTags } = await SessionStatsRepo.readEnhancedSessionStats({
        projectId,
        dateParam,
        phase2Only
      });

      return {
        overall: {
          totalSessions: parseInt(overall.total_sessions),
          avgDuration: parseFloat(overall.avg_duration) || null,
          avgProductivity: parseFloat(overall.avg_productivity) || null,
          totalTasksCreated: parseInt(overall.total_tasks_created),
          totalTasksCompleted: parseInt(overall.total_tasks_completed),
          totalContextsCreated: parseInt(overall.total_contexts_created),
          totalLOC: parseInt(overall.total_net_loc),
          totalTokens: parseInt(overall.total_tokens)
        },
        topTags
      };

    } catch (error) {
      logger.error('Failed to get enhanced session stats', error instanceof Error ? error : new Error('Unknown error'), {
        component: 'SessionStatsService',
        operation: 'getSessionStatsEnhanced',
        metadata: options
      });
      throw error;
    }
  }
};
