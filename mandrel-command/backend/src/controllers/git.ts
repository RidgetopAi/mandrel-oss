import { Response } from 'express';
import { AuthenticatedRequest } from '../types/auth';
import { db as pool } from '../database/connection';
import { logger } from '../config/logger';

/**
 * Git Controller
 * Handles git stats reads
 */

export class GitController {
  /**
   * GET /git/session/:sessionId/stats - Get git stats for a session
   */
  static async getSessionGitStats(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { sessionId } = req.params;

      const result = await pool.query(
        `SELECT 
          COUNT(DISTINCT gc.id) as total_commits,
          COALESCE(SUM(gc.files_changed), 0) as total_files_changed,
          COALESCE(SUM(gc.insertions), 0) as total_insertions,
          COALESCE(SUM(gc.deletions), 0) as total_deletions
        FROM commit_session_links csl
        JOIN git_commits gc ON csl.commit_id = gc.id
        WHERE csl.session_id = $1`,
        [sessionId]
      );

      const stats = result.rows[0];

      // Get file breakdown
      const filesResult = await pool.query(
        `SELECT 
          gfc.file_path,
          gfc.change_type,
          gfc.lines_added,
          gfc.lines_removed
        FROM commit_session_links csl
        JOIN git_commits gc ON csl.commit_id = gc.id
        JOIN git_file_changes gfc ON gc.id = gfc.commit_id
        WHERE csl.session_id = $1
        ORDER BY (gfc.lines_added + gfc.lines_removed) DESC`,
        [sessionId]
      );

      res.json({
        success: true,
        data: {
          summary: {
            total_commits: parseInt(stats.total_commits) || 0,
            total_files_changed: parseInt(stats.total_files_changed) || 0,
            total_insertions: parseInt(stats.total_insertions) || 0,
            total_deletions: parseInt(stats.total_deletions) || 0,
            net_lines: (parseInt(stats.total_insertions) || 0) - (parseInt(stats.total_deletions) || 0)
          },
          files: filesResult.rows
        }
      });

    } catch (error) {
      logger.error('Get session git stats error', { error });
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get git stats'
      });
    }
  }
}

export default GitController;
