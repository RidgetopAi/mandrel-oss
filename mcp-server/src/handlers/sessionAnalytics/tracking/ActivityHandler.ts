/**
 * Session Activity & File Tracking Handler
 * 
 * Read-only views for detailed session tracking.
 * - Activity timeline retrieval
 * - Modified-file listing
 */

import { SessionTracker } from '../../../services/session/SessionTracker.js';
import { MCPToolResponse } from '../types.js';
import { logger } from '../../../utils/logger.js';

export class ActivityHandler {
  /**
   * Get session activities with optional filtering (Phase 2D/2E)
   */
  static async getSessionActivitiesHandler(
    sessionId: string,
    activityType?: string,
    limit: number = 100
  ): Promise<MCPToolResponse> {
    try {
      const activities = await SessionTracker.getSessionActivities(sessionId, activityType, limit);

      if (activities.length === 0) {
        return {
          content: [{
            type: 'text',
            text: `📋 No activities found for session ${sessionId.substring(0, 8)}...\n\n` +
                  (activityType ? `🔍 Filter: ${activityType}\n\n` : '') +
                  `ℹ️  Record activities with session_record_activity()`
          }]
        };
      }

      const activityLines = activities.map((act, index) => {
        const timestamp = new Date(act.occurred_at).toISOString();
        const data = JSON.stringify(act.activity_data, null, 2);
        return `${index + 1}. **${act.activity_type}**\n` +
               `   ⏰ ${timestamp}\n` +
               (act.to_session_id ? `   🔗 Linked session: ${act.to_session_id}\n` : '') +
               `   📊 Data: ${data}`;
      });

      return {
        content: [{
          type: 'text',
          text: `📋 Session Activities (${activities.length})\n\n` +
                `🆔 Session: ${sessionId.substring(0, 8)}...\n` +
                (activityType ? `🔍 Filter: ${activityType}\n` : '') +
                `📊 Showing: ${activities.length} of max ${limit}\n\n` +
                `## Activity Timeline\n\n` +
                activityLines.join('\n\n')
        }]
      };
    } catch (error) {
      logger.error('❌ Failed to get session activities', error as Error, {
        component: 'ActivityHandler',
        operation: 'getSessionActivitiesHandler',
        metadata: { sessionId, activityType, limit }
      });
      throw error;
    }
  }

  /**
   * Get all files modified in session (Phase 2D/2E)
   */
  static async getSessionFilesHandler(
    sessionId: string
  ): Promise<MCPToolResponse> {
    try {
      const files = await SessionTracker.getSessionFiles(sessionId);

      if (files.length === 0) {
        return {
          content: [{
            type: 'text',
            text: `📁 No files modified in session ${sessionId.substring(0, 8)}...\n\n` +
                  `ℹ️  Record file modifications with session_record_file_edit()`
          }]
        };
      }

      const totalAdded = files.reduce((sum, f) => sum + f.lines_added, 0);
      const totalDeleted = files.reduce((sum, f) => sum + f.lines_deleted, 0);
      const totalNet = totalAdded - totalDeleted;

      const fileLines = files.map((file, index) => {
        const net = file.lines_added - file.lines_deleted;
        return `${index + 1}. **${file.file_path}**\n` +
               `   📊 LOC: +${file.lines_added} -${file.lines_deleted} (net: ${net >= 0 ? '+' : ''}${net})\n` +
               `   🔍 Source: ${file.source}\n` +
               `   ⏰ Modified: ${new Date(file.last_modified).toISOString()}`;
      });

      return {
        content: [{
          type: 'text',
          text: `📁 Session Files (${files.length})\n\n` +
                `🆔 Session: ${sessionId.substring(0, 8)}...\n` +
                `📊 Total LOC: +${totalAdded} -${totalDeleted} (net: ${totalNet >= 0 ? '+' : ''}${totalNet})\n\n` +
                `## Files Modified\n\n` +
                fileLines.join('\n\n')
        }]
      };
    } catch (error) {
      logger.error('❌ Failed to get session files', error as Error, {
        component: 'ActivityHandler',
        operation: 'getSessionFilesHandler',
        metadata: { sessionId }
      });
      throw error;
    }
  }
}
