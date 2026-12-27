/**
 * Sessions configuration — the single, named home for every Sessions-screen
 * tunable (no magic numbers in the components; see configs-not-hardcoded). Adjust
 * the list cap, the live/dormant threshold, the timeline page size, or query
 * staleness here and every part follows.
 */
import { SESSION_LIVENESS_DEFAULTS } from '@mandrel/contracts';
import type { BadgeVariant } from '../../components/ui';

const MS_PER_SEC = 1000;

export const SESSIONS_CONFIG = {
  /** Max rows pulled from `/api/sessions` (the backend caps at this too). */
  listLimit: 1000,
  /**
   * A live (not-ended) session whose last activity is newer than this is shown
   * "live"; older than this it is "dormant". Ended sessions are always "ended".
   */
  liveWithinMs: SESSION_LIVENESS_DEFAULTS.liveActivityWithinSec * MS_PER_SEC,
  /**
   * The heartbeat rule the Live section describes. Derived from the shared defaults in
   * @mandrel/contracts; the server decides the state, this only words the rule in the section
   * subtitle.
   */
  heartbeatFreshMs: SESSION_LIVENESS_DEFAULTS.heartbeatFreshSec * MS_PER_SEC,
  lostAfterMs: SESSION_LIVENESS_DEFAULTS.lostAfterSec * MS_PER_SEC,
  /** How many timeline events an expanded stream shows before "show earlier". */
  timelineInitialCount: 6,
  /** react-query staleTime for the Sessions reads. */
  staleTimeMs: 1000 * 60 * 2,
  /**
   * How often the Sessions page re-reads its live-state query (Live / Quiet / LOST and the
   * cards' last-activity / heartbeat ages) WHILE THE PAGE IS MOUNTED AND VISIBLE
   * (an earlier decision option B). The server no longer NOTIFYs on heartbeat /
   * last_activity_at / counter writes (migration 123), so presence freshness comes from this
   * poll, not from SSE. react-query only polls while an observer is mounted, and
   * `refetchIntervalInBackground: false` pauses it in a hidden tab.
   */
  livePollMs: 1000 * 15,
} as const;

/**
 * Token-driven palette the project dot cycles through (deterministic per project
 * id). CSS custom-property names only — resolved with `var(--x)` at the callsite,
 * so no hex ever lands in the component or stylesheet.
 */
export const PROJECT_DOT_PALETTE = [
  '--teal',
  '--blue',
  '--violet',
  '--green',
  '--amber',
  '--rose',
] as const;

/** Deterministic palette index for a project id (stable dot colour per project). */
export function projectDotVar(seed: string | undefined | null): string {
  if (!seed) return PROJECT_DOT_PALETTE[0];
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return PROJECT_DOT_PALETTE[h % PROJECT_DOT_PALETTE.length];
}

/**
 * Actor display constants + helpers now live in ONE shared source
 * (`src/config/actor.ts`) so the neutral label and the anonymous→unattributed
 * normalization can't drift across screens. Re-exported here for back-compat with
 * existing `./config` importers.
 */
export {
  UNATTRIBUTED_ACTOR,
  ANONYMOUS_ACTOR,
  isAttributed,
  actorLabel,
  ACTOR_DOT_PALETTE,
  actorDotVar,
} from '../../config/actor';

/** A session's derived lifecycle status (drives the StatusPill tone + grouping). */
export type SessionStatus = 'live' | 'dormant' | 'ended';

/**
 * The finer state of a session that is in the Live section. All three
 * group as `live`; the server decides which one (backend config/sessionLiveness.ts).
 *   live  — owner proven alive (fresh heartbeat) or, with no heartbeat, recent writes
 *   quiet — owner alive (fresh heartbeat) but no writes for a while
 *   lost  — owner HAS heartbeated before and stopped: shown as a warning, never under Dormant
 */
export type LiveState = 'live' | 'quiet' | 'lost';

/** The timeline event kinds we render (mock `.kind` chips) → Badge variant. */
export type TimelineKind =
  | 'handoff'
  | 'milestone'
  | 'completion'
  | 'decision'
  | 'task'
  | 'context'
  | 'commit';

/** kind → Badge tint, matching the locked mock's colour coding. */
export const KIND_TONE: Record<TimelineKind, BadgeVariant> = {
  handoff: 'teal',
  milestone: 'violet',
  completion: 'green',
  decision: 'blue',
  task: 'green',
  context: 'violet',
  commit: 'neutral',
} as const;

/**
 * Map a raw context_type onto a timeline kind. Context rows carry the real Mandrel
 * context type (milestone / completion / handoff / …); anything else is a generic
 * "context" event.
 */
export function contextKind(contextType: string | undefined): TimelineKind {
  switch (contextType) {
    case 'handoff':
      return 'handoff';
    case 'milestone':
      return 'milestone';
    case 'completion':
      return 'completion';
    case 'decision':
      return 'decision';
    default:
      return 'context';
  }
}

/**
 * Status-filter options for the toolbar (client-side filter over the list).
 *
 * These values must line up with `deriveStatus`'s three outcomes, because the page
 * groups on the derived status. Before `dormant` existed here, "Live" meant "not
 * ended" and so rendered the Live now AND Dormant groups together — honest, but it
 * could not express the one question the split was built to answer. Adding the third
 * option is what makes the filter and the grouping speak the same language.
 */
export const STATUS_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live now' },
  { value: 'dormant', label: 'Dormant' },
  { value: 'ended', label: 'Ended' },
] as const;

export type StatusFilterValue = (typeof STATUS_FILTERS)[number]['value'];

/**
 * Loop-activity rendering (an earlier decision items 1/5/6). The server stores
 * the events (mcp-server session activity, 3a); everything the card says about them is named
 * here, once, so the wording and the rules are tunable and testable.
 */
export const LOOP_ACTIVITY_CONFIG = {
  /** A session whose title/goal carries this marker ran in a cloud lane (2/4). */
  cloudMarker: '☁ cloud',
  /** The glyph the card shows for a cloud session. */
  cloudBadge: '☁',
  /** Shown beside the glyph, for assistive tech and the tooltip. */
  cloudBadgeLabel: 'cloud session',
  /** An id8 inside a session title (e.g. "lane-b67d0e42-r1") — the punch fallback. */
  titlePunchIdPattern: /(?<![0-9a-f])([0-9a-f]{8})(?![0-9a-f])/,
  /** Wording for an activity row that has no `detail`. */
  kindLabels: {
    assigned: 'assigned',
    received: 'received',
    built: 'built',
    walk_start: 'walkthrough started',
    walk_pass: 'walkthrough PASS',
    walk_fail: 'walkthrough FAIL',
    walk_unmeasured: 'walkthrough could not measure',
    rootcheck: 'root check',
    merge_start: 'merge gate running',
    merge_skip: 'merge skipped',
    merge_gate_red: 'merge gate RED',
    merged: 'merged',
    note: 'note',
  } as Record<string, string>,
  /**
   * How a declared toSessionId link reads, by event kind. The two inbound kinds point BACK at
   * the session that gave the work; everything else points FORWARD at the session it was
   * handed to.
   */
  linkWording: {
    assigned: { arrow: '←', verb: 'assigned by' },
    received: { arrow: '←', verb: 'received from' },
  } as Record<string, { arrow: string; verb: string }>,
  linkWordingDefault: { arrow: '→', verb: 'handed to' },
  /** Trailing glyph on a link that opens another session's detail. */
  linkGlyph: '↗',
  /** The attachment kind the Walkthrough critic uploads as proof. */
  evidenceKind: 'evidence',
  /** react-query staleTime for the evidence read. */
  evidenceStaleMs: 1000 * 60 * 2,
} as const;
