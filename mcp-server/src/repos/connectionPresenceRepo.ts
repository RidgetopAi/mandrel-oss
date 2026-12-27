/**
 * connectionPresenceRepo — the ONLY SQL home of connection presence's two session reads (W3.3).
 * Every function takes a REQUIRED Queryable first (no default) and reads no env. Moved verbatim
 * out of services/session/connectionPresence.ts: same SQL text, same parameter order. The
 * service keeps every decision (already-gone / kept / ended, the endSession loop, the logs).
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The two columns the close-time decision reads. */
export interface ConnectionCloseRow {
  creation_reason: string | null;
  ended_at: Date | string | null;
}

/** The session row (creation_reason, ended_at) for a closing connection; empty when absent. */
export async function readSessionCloseRow(q: Queryable, sessionId: string): Promise<ConnectionCloseRow[]> {
  const r = await q.query(
    `SELECT creation_reason, ended_at FROM sessions WHERE id = $1`,
    [sessionId]
  );
  return r.rows;
}

/** Open presence-only sessions idle past `idleSeconds` (passed as a string, cast in SQL). */
export async function readConnectedIdleSessions(q: Queryable, idleSeconds: string): Promise<Array<{ id: string }>> {
  const r = await q.query(
    `SELECT s.id FROM sessions s
        WHERE s.ended_at IS NULL
          AND s.creation_reason = 'connect'
          AND COALESCE(s.activity_count, 0) = 0
          AND NOT EXISTS (SELECT 1 FROM contexts c WHERE c.session_id = s.id)
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.session_id = s.id)
          AND NOT EXISTS (SELECT 1 FROM technical_decisions d WHERE d.session_id = s.id)
          AND GREATEST(s.started_at, s.last_activity_at, s.last_heartbeat_at)
              < now() - ($1 || ' seconds')::interval`,
    [idleSeconds]
  );
  return r.rows;
}
