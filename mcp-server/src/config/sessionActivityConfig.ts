/**
 * SESSION ACTIVITY (an earlier decision — Sessions live 3a).
 *
 * `session({action:'activity', kind, detail, ...})` lets the loop write a handoff/event onto an
 * agent's OPEN session. Everything tunable about that write lives here, once; the zod schema,
 * the route handler and the tests all import these — nothing re-spells the enum or the cap.
 */

import { envInt } from './sessionConfig.js';

/**
 * The closed set of event kinds. Kept in ONE place: the zod enum, the tool schema and the
 * handler's own guard all derive from this tuple.
 */
export const SESSION_ACTIVITY_KINDS = [
  'assigned',
  'received',
  'built',
  'walk_start',
  'walk_pass',
  'walk_fail',
  'walk_unmeasured',
  'rootcheck',
  'merge_start',
  'merge_skip',
  'merge_gate_red',
  'merged',
  'note',
] as const;

export type SessionActivityKind = (typeof SESSION_ACTIVITY_KINDS)[number];

export function isSessionActivityKind(v: unknown): v is SessionActivityKind {
  return typeof v === 'string' && (SESSION_ACTIVITY_KINDS as readonly string[]).includes(v);
}

/** Max length of `detail`. Env-tunable (MANDREL_SESSION_ACTIVITY_DETAIL_MAX); default 500. */
export const SESSION_ACTIVITY_DETAIL_MAX: number = envInt('MANDREL_SESSION_ACTIVITY_DETAIL_MAX', 500);

/**
 * Marker stamped into activity_data.source so the read model can tell a loop-written event
 * apart from the tracker's own auto-recorded activity rows.
 */
export const SESSION_ACTIVITY_SOURCE = 'session_activity';

/** Named refusal codes (structuredContent.error). Nothing is written for any of them. */
export const SESSION_ACTIVITY_ERRORS = [
  'no_open_session',
  'session_ended',
  'session_not_found',
  'unknown_kind',
  'detail_too_long',
  'to_session_not_found',
  'to_session_other_project',
  'task_not_found',
  'task_ambiguous',
] as const;
export type SessionActivityError = (typeof SESSION_ACTIVITY_ERRORS)[number];
