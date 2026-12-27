/**
 * Sessions data hooks — every read/write rides the UNIFIED client (`api.<domain>.*`)
 * through react-query, mirroring the Dashboard reference. NO axios/generated clients
 * here. The list feeds the accordion; the detail lazy-loads when a stream expands;
 * the projects list feeds the filter.
 */
import { queryKeys } from '../../lib/queryKeys';
import { useQuery } from '@tanstack/react-query';
import type { AxiosRequestConfig } from 'axios';
import { api } from '../../api';
import type { Session, SessionDetail, LoopActivity } from '../../types/session';
import { SESSIONS_CONFIG } from './config';

/**
 * The fields `/api/sessions` serialises that the Sessions list actually renders.
 * The read model now serialises `actor` — the "who ran it"
 * attribution (e.g. "coordinator", "tick", or null when unstamped). It drives the
 * per-card actor chip and the actor filter; it is NOT an authz boundary.
 */
export interface SessionListRow {
  id: string;
  display_id?: string;
  project_id?: string;
  project_name?: string;
  title?: string;
  description?: string;
  session_goal?: string;
  tags?: string[];
  ai_model?: string;
  session_type?: string;
  status?: string;
  /** Who ran the session (attribution). Null for unstamped / pre-actor sessions. */
  actor?: string | null;
  /** The actor as the client declared it (original case) — link-building only; identity is `actor`. */
  actor_declared?: string | null;
  started_at?: string;
  created_at?: string;
  ended_at?: string | null;
  last_activity_at?: string;
  last_context_at?: string;
  /**
   * Owner proof-of-life (session heartbeat); null/absent = never
   * heartbeated. NOT content activity.
   */
  last_heartbeat_at?: string | null;
  /** Latest EXPLICIT heartbeat call only; LOST is derived from this, never from presence beats. */
  last_explicit_heartbeat_at?: string | null;
  /**
   * The backend's ONE liveness derivation (config/sessionLiveness.ts). Absent on an older
   * backend — the client then falls back to the legacy activity rule.
   */
  liveness?: 'live' | 'quiet' | 'lost' | 'dormant' | 'ended';
  /**
   * WHY the row exists (migration 068/117). `connect` = minted when a client CONNECTED (MCP
   * initialize with X-Actor-ID). Null/absent = not recorded.
   */
  creation_reason?: 'explicit' | 'automatic-write' | 'reconnect' | 'connect' | null;
  /**
   * pg NUMERIC/BIGINT come back as strings — parse at the callsite.
   * Tokens are the ONE metric with no child table: they cannot be recomputed, so this is
   * the raw `sessions.total_tokens` column. Sessions finalized before an earlier task had
   * their token history destroyed and will legitimately read 0 forever.
   */
  total_tokens?: string | number;
  /**
   * Every count below is DERIVED server-side from the child tables (contexts / tasks /
   * technical_decisions by session_id) — never the denormalized `sessions.*_created`
   * counters, which SessionRepo.finish() zeroed on every session end.
   * The `*_created` name and its `*_count` sibling carry the SAME derived value, so the
   * old defensive `contexts_created ?? context_count` chain is no longer meaningful:
   * read ONE field. Chains are what let a broken `0` win over a correct fallback, since
   * `??` only falls through on null/undefined.
   */
  contexts_created?: number;
  context_count?: number;
  tasks_created?: number;
  task_count?: number;
  decisions_created?: number;
  decision_count?: number;
  files_modified_count?: number;
  /** Newest loop-written handoff/event on this session (null: none recorded). */
  latest_activity?: LoopActivity | null;
  /** Newest loop event that names a punch (task) — the card's punch id8 + title. */
  punch_activity?: LoopActivity | null;
  /** Newest event whose link points BACK ("← assigned by X" / "← received from X"). */
  inbound_link_activity?: LoopActivity | null;
  /** Newest event whose link points FORWARD ("→ handed to Y"). */
  outbound_link_activity?: LoopActivity | null;
}

/**
 * GET /api/sessions — the page's sessions, newest first (Command backend, Postgres).
 *
 * ── THE PROJECT FILTER IS SERVER-SIDE (an earlier epic §E) ─────────────────────────────
 * It used to be applied CLIENT-SIDE, over whatever the un-filtered `limit`-capped page
 * happened to contain. That is not a filter, it is a filter-shaped subset: with the cap
 * at `SESSIONS_CONFIG.listLimit`, a project whose sessions are all older than the newest
 * N across every project renders as "No sessions" — correct-looking, and wrong. It also
 * meant every project's rows crossed the wire to draw one project's screen.
 *
 * `/api/sessions` already resolves its scope server-side through `resolveListScope`
 * (backend/src/services/projectListScope.ts), so the fix is to NAME the project rather
 * than to fetch everything and hide most of it.
 *
 * `projectId` is passed RAW, `'all'` included: the backend reads `'all'` on a query source
 * as EXPLICITLY UNSCOPED (projectScopeResolver's `UNSCOPED_SENTINEL`), which is a
 * different, deliberate request from omitting the param — omitting it means "scope me by
 * the ambient header", i.e. the user's default project, which is not what the page shows.
 *
 * `scope` is the page's per-request scope (`usePageProject().scope`). Passing it is what
 * keeps the header on THIS page's project instead of the pinned ambient default.
 *
 * Pass `actor` to slice the list to one actor server-side (the `?actor=` param);
 * omit it for the full, unsliced list. Both `projectId` and `actor` are part of
 * the query key, so changing either re-fetches rather than serving the last one's rows.
 */
export function useSessions(args: {
  projectId: string | undefined;
  scope: () => AxiosRequestConfig;
  enabled: boolean;
  actor?: string;
}) {
  const { projectId, scope, enabled, actor } = args;
  return useQuery<SessionListRow[]>({
    queryKey: queryKeys.sessions.list(SESSIONS_CONFIG.listLimit, projectId ?? null, actor ?? null),
    enabled,
    queryFn: async () => {
      const rows = (await api.sessions.list(
        {
          limit: SESSIONS_CONFIG.listLimit,
          ...(projectId ? { project_id: projectId } : {}),
          ...(actor ? { actor } : {}),
        },
        scope()
      )) as Session[];
      return rows as unknown as SessionListRow[];
    },
    staleTime: SESSIONS_CONFIG.staleTimeMs,
    // Live presence no longer rides SSE (mig 123: bookkeeping writes don't NOTIFY): poll while
    // mounted + visible. Unmount drops the observer, which stops the timer.
    refetchInterval: SESSIONS_CONFIG.livePollMs,
    refetchIntervalInBackground: false,
  });
}

/** GET /api/sessions/:id — full session detail, lazy (only when a stream expands). */
export function useSessionDetail(id: string | null, enabled: boolean) {
  return useQuery<SessionDetail>({
    queryKey: queryKeys.sessions.detail(id),
    queryFn: () => api.sessions.get(id as string),
    enabled: Boolean(id) && enabled,
    staleTime: SESSIONS_CONFIG.staleTimeMs,
    refetchInterval: SESSIONS_CONFIG.livePollMs,
    refetchIntervalInBackground: false,
  });
}
