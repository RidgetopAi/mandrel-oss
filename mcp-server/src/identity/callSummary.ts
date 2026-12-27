/**
 * callSummary — the first measurement of WHO calls this instance and HOW (W3.2 punch 8,
 * slice plan 3.6). In-memory COUNTS per cell, flushed as ONE structured log line per
 * interval (CALL_SUMMARY_INTERVAL_MS). A cell is
 *   entry x credential kind x principal status x identified x explicit project x op effect.
 * Counts only: a cell holds no id, token, header value or argument text, so the emitted line
 * cannot leak one. Nothing reads these counts for behaviour.
 *
 * Window rules ( G2: a restart must not drop up to an hour of counts):
 *  - Every line carries, besides intervalMs/calls/cells/scope, three ADDITIVE keys: `partial`
 *    (false on every hourly line, true on the line a graceful stop writes), `windowStart` and
 *    `windowEnd` (ISO timestamps of the window the counts cover). Existing keys keep their shape.
 *  - stopCallSummary(), when the summary was started, writes the partial window as ONE final
 *    line and then stops. A stop when never started, or a second stop, writes nothing.
 *  - An EMPTY window (zero calls) still writes its line (calls 0, cells [],
 *    scope.refusals 0), so a missing final line always means the process did not stop
 *    gracefully: a crash or SIGKILL cannot flush, and its partial window is lost.
 */
import {
  CALL_SUMMARY_INTERVAL_MS,
  CALL_SUMMARY_LOG_MESSAGE,
  type CallEntry,
  type CallSummaryPrincipal,
  type CredentialKind,
} from '../config/callContextConfig.js';
import type { OpEffect } from '../config/opRegistry.js';
import { logger } from '../utils/logger.js';

export interface CallSummaryShape {
  readonly entry: CallEntry;
  readonly credential: CredentialKind;
  readonly principal: CallSummaryPrincipal;
  /** The caller declared an X-Connection-ID. */
  readonly identified: boolean;
  /** The call names a project (project / projectId argument). */
  readonly explicitProject: boolean;
  readonly effect: OpEffect;
}

export interface CallSummaryCell extends CallSummaryShape {
  readonly count: number;
}

/** The D3 scope-ladder counters (W3.2), counts only. */
export interface ScopeFlush {
  readonly missingContext: number;
  readonly unresolvedPrincipal: number;
  /** W3.2 punch 14: calls refused with [PROJECT_SCOPE_UNRESOLVED] under principal mode. */
  readonly refusals: number;
}

/** The authorize counters (M5c), counts only. evaluated = allow + wouldDeny + couldNotCheck. */
export interface AuthorizeFlush {
  readonly evaluated: number;
  readonly wouldDeny: number;
  readonly couldNotCheck: number;
}

export interface CallSummaryFlush {
  readonly calls: number;
  readonly cells: CallSummaryCell[];
  readonly scope: ScopeFlush;
  readonly authorize: AuthorizeFlush;
}

const counts = new Map<string, CallSummaryCell>();
let timer: NodeJS.Timeout | null = null;
/** Start of the window the current counts cover; set on start, advanced on every emit. */
let windowStart: Date | null = null;

const freshScope = () => ({
  missingContext: 0,
  unresolvedPrincipal: 0,
  refusals: 0,
});
let scopeCounts = freshScope();

const freshAuthorize = () => ({ evaluated: 0, wouldDeny: 0, couldNotCheck: 0 });
let authorizeCounts = freshAuthorize();

/** Count one call authorize evaluated and allowed. */
export function recordAuthorizeAllow(): void {
  authorizeCounts.evaluated += 1;
}

/** Count one call authorize evaluated and denied. */
export function recordAuthorizeWouldDeny(): void {
  authorizeCounts.evaluated += 1;
  authorizeCounts.wouldDeny += 1;
}

/** Count one call authorize could not check (unchecked principal, or the evaluation threw). */
export function recordAuthorizeCouldNotCheck(): void {
  authorizeCounts.evaluated += 1;
  authorizeCounts.couldNotCheck += 1;
}

/** Count one call that reached the ladder with no CallContext on its ambient scope. */
export function recordScopeMissingContext(): void {
  scopeCounts.missingContext += 1;
}

/** Count one call whose CallContext carried no RESOLVED principal (nothing to key the ladder on). */
export function recordScopeUnresolvedPrincipal(): void {
  scopeCounts.unresolvedPrincipal += 1;
}

/** Count one call refused with [PROJECT_SCOPE_UNRESOLVED]. */
export function recordScopeRefusal(): void {
  scopeCounts.refusals += 1;
}

const keyOf = (s: CallSummaryShape): string =>
  [s.entry, s.credential, s.principal, s.identified, s.explicitProject, s.effect].join('|');

/** Count one call. Never throws. */
export function recordCall(shape: CallSummaryShape): void {
  try {
    const key = keyOf(shape);
    const prev = counts.get(key);
    counts.set(key, { ...shape, count: (prev?.count ?? 0) + 1 });
  } catch {
    /* a counter must never fail a call */
  }
}

/** Return the counts since the last flush and reset them. */
export function flushCallSummary(): CallSummaryFlush {
  const cells = [...counts.values()];
  counts.clear();
  const sc = scopeCounts;
  scopeCounts = freshScope();
  const az = authorizeCounts;
  authorizeCounts = freshAuthorize();
  return {
    calls: cells.reduce((n, c) => n + c.count, 0),
    cells,
    scope: sc,
    authorize: az,
  };
}

/** Flush and log ONE line. The line carries cells only (counts), never a value from a call. */
export function emitCallSummary(partial: boolean = false): CallSummaryFlush {
  const now = new Date();
  const flushed = flushCallSummary();
  logger.info(CALL_SUMMARY_LOG_MESSAGE, {
    metadata: {
      intervalMs: CALL_SUMMARY_INTERVAL_MS,
      ...flushed,
      partial,
      windowStart: (windowStart ?? now).toISOString(),
      windowEnd: now.toISOString(),
    },
  });
  windowStart = now;
  return flushed;
}

export function startCallSummary(intervalMs: number = CALL_SUMMARY_INTERVAL_MS): void {
  if (timer) return;
  windowStart = new Date();
  timer = setInterval(() => emitCallSummary(false), intervalMs);
  timer.unref();
}

/** Stop; if it was started, write the partial window as ONE final line first. Idempotent. */
export function stopCallSummary(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  try {
    emitCallSummary(true);
  } finally {
    windowStart = null;
  }
}
