/**
 * SessionSweepRepo - The session sweep SQL functions the reaper (SessionTimeoutService)
 * drives: dormant_idle_sessions, find_sessions_to_close and timeout_inactive_sessions.
 * Returns the rows as the database function produced them. Errors propagate on purpose:
 * the reaper's failure escalation counts on seeing them.
 */

import { db } from '../../../../config/database.js';

export const SessionSweepRepo = {
  /** Demote active/interrupted sessions idle past `idle` to dormant; one row per session. */
  async markIdleSessionsDormant(idle: string): Promise<any[]> {
    const result = await db.query(
      `SELECT * FROM dormant_idle_sessions($1::INTERVAL)`,
      [idle]
    );
    return result.rows;
  },

  /** Read-only: sessions past the hard cap (idle) or the absolute cap (since start). */
  async findSessionsToClose(hardCap: string, absoluteCap: string): Promise<any[]> {
    const result = await db.query(
      `SELECT session_id, reason FROM find_sessions_to_close($1::INTERVAL, $2::INTERVAL)`,
      [hardCap, absoluteCap]
    );
    return result.rows;
  },

  /** End active/interrupted sessions idle past `idle`; one row per session reaped. */
  async timeoutInactiveSessions(idle: string): Promise<any[]> {
    const result = await db.query(
      `SELECT * FROM timeout_inactive_sessions($1::INTERVAL)`,
      [idle]
    );
    return result.rows;
  },
};
