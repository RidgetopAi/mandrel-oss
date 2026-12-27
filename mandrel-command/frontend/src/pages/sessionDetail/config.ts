/**
 * Session-detail configuration — the single, named home for every tunable on the
 * session-scoped detail screen (house rule configs-not-hardcoded). Query staleness,
 * the live/dormant recency threshold, the tab set, and the per-tab list caps all live
 * here so the parts stay declarative.
 *
 * DATA MAP (policy — show what's REAL, never fabricate). Every one of the five
 * tabs is wired to a REAL endpoint through the unified `api.sessions.*` client:
 *  - Contexts  → `api.sessions.get(id).contexts`   (GET /api/sessions/:id)
 *  - Tasks     → `api.sessions.get(id).tasks`       (GET /api/sessions/:id)
 *  - Decisions → `api.sessions.get(id).decisions`   (GET /api/sessions/:id)
 *  - Files     → `api.sessions.files(id)`           (GET /api/v2/sessions/:id/files)
 *  - Timeline  → contexts + decisions + tasks + linked_commits from the detail read,
 *                merged recent-first by `buildTimeline` (sessions/parts) — all REAL.
 * When a tab's array is empty we show an honest empty state (never a fabricated row).
 */
import { SESSION_LIVENESS_DEFAULTS, type DecisionStatus } from '@mandrel/contracts';
import type { BadgeVariant } from '../../components/ui';

const MS_PER_SEC = 1000;

export const SESSION_DETAIL_CONFIG = {
  /** react-query staleTime for the session detail read (contexts/tasks/decisions). */
  detailStaleMs: 1000 * 60 * 2,
  /**
   * Poll interval for the detail read while the page is mounted + visible. The header's
   * last-activity / presence no longer rides SSE (bookkeeping writes stopped NOTIFYing, an earlier task
   * / migration 123). Mirrors SESSIONS_CONFIG.livePollMs.
   */
  detailPollMs: 1000 * 15,
  /** react-query staleTime for the files read (its own endpoint). */
  filesStaleMs: 1000 * 60 * 2,
  /**
   * A not-ended session whose last activity is newer than this reads "live"; older
   * reads "dormant". An ended session (ended_at set) is always "ended". Matches the
   * Sessions LIST threshold so the status pill agrees across both surfaces.
   */
  liveWithinMs: SESSION_LIVENESS_DEFAULTS.liveActivityWithinSec * MS_PER_SEC,
  /** How many timeline events to show before the "show earlier" toggle. */
  timelineInitialCount: 12,
} as const;

/** The five tabs, in order. `key` selects the panel in SessionDetail.tsx. */
export type TabKey = 'contexts' | 'tasks' | 'decisions' | 'files' | 'timeline';

/** The task status → Badge tint (mirrors the Tasks screen colour coding). */
export const TASK_STATUS_TONE: Record<string, BadgeVariant> = {
  todo: 'neutral',
  in_progress: 'blue',
  completed: 'green',
  blocked: 'amber',
  cancelled: 'rose',
} as const;

/** The task type → Badge tint. */
export const TASK_TYPE_TONE: Record<string, BadgeVariant> = {
  feature: 'blue',
  bugfix: 'rose',
  refactor: 'amber',
  test: 'green',
  documentation: 'violet',
} as const;

/** The task priority → Badge tint. */
export const TASK_PRIORITY_TONE: Record<string, BadgeVariant> = {
  low: 'neutral',
  medium: 'blue',
  high: 'amber',
  urgent: 'rose',
} as const;

/** The file source → Badge tint. */
export const FILE_SOURCE_TONE: Record<string, BadgeVariant> = {
  tool: 'blue',
  git: 'green',
  manual: 'amber',
} as const;

/**
 * The decision status → Badge tint, keyed by the contracts status type: a key that is not a
 * status, or a status left out, fails to compile.
 */
export const DECISION_STATUS_TONE: Record<DecisionStatus, BadgeVariant> = {
  active: 'green',
  deprecated: 'neutral',
  superseded: 'neutral',
  under_review: 'amber',
};

/** The tint for a status the map does not name (absent, or not a real status). */
export const DECISION_STATUS_FALLBACK_TONE: BadgeVariant = 'amber';

/** A decision status → Badge tint; anything that is not an own key of the map reads amber. */
export function decisionStatusTone(status: string | undefined): BadgeVariant {
  if (status !== undefined && Object.hasOwn(DECISION_STATUS_TONE, status)) {
    return DECISION_STATUS_TONE[status as DecisionStatus];
  }
  return DECISION_STATUS_FALLBACK_TONE;
}

/** A decision impact → Badge tint (high/critical read as alert). */
export function decisionImpactTone(impact: string | undefined): BadgeVariant {
  if (impact === 'high' || impact === 'critical') return 'rose';
  return 'blue';
}
