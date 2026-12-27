/**
 * WORKED-HERE EDGES — the named rule (part 1 of 2
 * of an earlier change; scope locked 2026-11-05, option A of an earlier decision).
 *
 * STANDING PRINCIPLE (the operator): NO HARDCODED VARIABLES. This ONE module owns the three things
 * the mint rule turns on — the meaningful-field list per record type, the system-actor list,
 * and the cap on the edge's `changes` list. services/workedOn.ts reads all three from here
 * and nowhere else.
 *
 * THE RULE: a record joins a branch only when CREATED there. Update-shaped work (triage,
 * cleanup, review) left no trace on the branch it was done from. When a caller standing on a
 * DECLARED position makes a MEANINGFUL update to a record, one `worked_on` edge
 * (record → spine) is minted. A repeat update appends to that edge's metadata `changes`.
 * The record's home membership never moves. `worked_on` is NOT an outcome/trust edge.
 */

/** The record kinds an update can touch. */
export const WORKED_ON_RECORD_TYPES = ['task', 'decision', 'context'] as const;
export type WorkedOnRecordType = (typeof WORKED_ON_RECORD_TYPES)[number];

/**
 * THE MEANINGFUL-FIELD LIST, per record type. An update that touches none of these is NOT
 * meaningful (tag-only, title/description touch-ups, metadata-only) and mints nothing.
 *
 * Two kinds of entry, deliberately distinguished because they have different tests:
 *   • CHANGE fields — meaningful only when the new value DIFFERS from the stored one
 *     (task status/stage, decision status/outcomeStatus). Re-sending `status=todo` on a todo
 *     task is not work.
 *   • EVENT fields — meaningful whenever supplied non-empty (task `notes` = a note added;
 *     context `content` = content edited).
 * Decision "answered" is its own predicate: answerStatus transitioning to `answeredValue`.
 */
export const WORKED_ON_MEANINGFUL_FIELDS = {
  task: { change: ['status', 'stage'], event: ['notes'] },
  decision: { change: ['status', 'outcomeStatus'], event: [], answered: true },
  context: { change: [], event: ['content'] },
} as const;

/** The answerStatus value that means a decision was answered (decisionVocab ANSWER_STATUSES). */
export const WORKED_ON_ANSWERED_VALUE = 'decided';

/** Read a comma-separated list env var, falling back to `fallback` on missing/blank. */
function envStrList(name: string, fallback: readonly string[]): readonly string[] {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw.trim() === '') return fallback;
  const parts = raw.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
  return parts.length > 0 ? parts : fallback;
}

/** Read a positive-integer env var, falling back to `fallback` on missing/garbage. */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

export const WORKED_ON_CONFIG = {
  /**
   * System actors that never mint a worked_on edge: the picker, the merge actor, and the
   * tick. Their updates are machinery, not someone standing on a branch doing work.
   * Compared against the normalized (lowercase slug) actor.
   */
  systemActors: envStrList('MANDREL_WORKED_ON_SYSTEM_ACTORS', ['picker', 'merge-actor', 'tick']),

  /**
   * Most entries kept in a worked_on edge's metadata `changes` list. The OLDEST are dropped
   * past the cap, so a long-lived edge stays bounded while still showing recent activity.
   */
  maxChanges: envInt('MANDREL_WORKED_ON_MAX_CHANGES', 50),
} as const;

/** The `created_by` stamp on every worked_on edge. */
export const WORKED_ON_CREATED_BY = 'auto:worked_on';

/** The closed set of reasons a worked_on mint was skipped. */
export const WORKED_ON_SKIP_REASONS = [
  'not-meaningful',
  'system-actor',
  'no-position',
  'not-declared-position',
  'record-is-spine',
  'already-member',
  'no-project',
  'key-refused',
  'spine-missing',
  'mint-failed',
] as const;
export type WorkedOnSkipReason = (typeof WORKED_ON_SKIP_REASONS)[number];
