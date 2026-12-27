/**
 * Loop-activity read model for the Sessions page.
 *
 *   • latestForSessions(ids) — the newest loop activity per session + the punch it concerns,
 *     one batched query for a whole list page (no per-row N+1).
 *   • listForSession(id)     — a session's loop activities (newest first), each with the linked
 *     session (toSessionId) resolved to a displayable label and the punch task title.
 *
 * Everything is read from `session_activities` (activity_data jsonb + the to_session_id link
 * column from migration 116) joined to `sessions` / `tasks`. Rows without a loop marker
 * (the tracker's own auto-recorded activity) are never returned.
 */
import { db as pool } from '../database/connection';
import { findLatestLoopRows, findLoopRowsForSession } from '../repos/sessionLoopActivityRepo';
import { LOOP_ACTIVITY_SOURCE, LOOP_ACTIVITY_DETAIL_LIMIT, LOOP_INBOUND_KINDS } from '../config/sessionLoopActivity';

export interface LinkedSessionRef {
  id: string;
  title: string | null;
  actor: string | null;
  display_id: string | null;
}

export interface LoopActivity {
  id: number;
  session_id: string;
  kind: string;
  occurred_at: string;
  detail: string | null;
  task_id: string | null;
  task_title: string | null;
  on_behalf_of: string | null;
  recorded_by: string | null;
  to_session_id: string | null;
  to_session: LinkedSessionRef | null;
}

function toActivity(r: any): LoopActivity {
  return {
    id: Number(r.id),
    session_id: r.session_id,
    kind: r.kind,
    occurred_at: new Date(r.occurred_at).toISOString(),
    detail: r.detail ?? null,
    task_id: r.task_id ?? null,
    task_title: r.task_title ?? null,
    on_behalf_of: r.on_behalf_of ?? null,
    recorded_by: r.recorded_by ?? null,
    to_session_id: r.to_session_id ?? null,
    to_session: r.to_session_id
      ? {
          id: r.to_session_id,
          title: r.ls_title ?? null,
          actor: r.ls_actor ?? null,
          display_id: r.ls_display_id ?? null,
        }
      : null,
  };
}

export interface LatestLoopActivity {
  latest: LoopActivity;
  punch: LoopActivity | null;
  inbound: LoopActivity | null;
  outbound: LoopActivity | null;
}

export const SessionLoopActivityService = {
  /**
   * Per session id: the newest loop activity, the newest that names a punch task, and the
   * newest INBOUND / OUTBOUND declared link (so a card can show both "← assigned by X" and
   * "→ handed to Y" even when neither is the latest event).
   */
  async latestForSessions(sessionIds: string[]): Promise<Map<string, LatestLoopActivity>> {
    const out = new Map<string, LatestLoopActivity>();
    if (sessionIds.length === 0) return out;
    const rows = await findLatestLoopRows(pool, sessionIds, LOOP_ACTIVITY_SOURCE, [...LOOP_INBOUND_KINDS]);
    for (const r of rows) {
      const act = toActivity(r);
      const cur = out.get(act.session_id) ?? { latest: act, punch: null, inbound: null, outbound: null };
      if (r.slot === 'latest') cur.latest = act;
      else cur[r.slot as 'punch' | 'inbound' | 'outbound'] = act;
      out.set(act.session_id, cur);
    }
    return out;
  },

  /** A session's loop activities, newest first. */
  async listForSession(sessionId: string, limit: number = LOOP_ACTIVITY_DETAIL_LIMIT): Promise<LoopActivity[]> {
    const rows = await findLoopRowsForSession(pool, sessionId, LOOP_ACTIVITY_SOURCE, limit);
    return rows.map(toActivity);
  },
};
