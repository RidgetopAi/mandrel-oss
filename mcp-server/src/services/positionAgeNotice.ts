/**
 * POSITION AGE NOTICE — the sentence. The threshold, env name and age formatter stay in
 * config/positionAgeNoticeConfig.ts (config is a leaf and cannot import a service type).
 */

import type { BranchPosition } from './branchPosition.js';
import { stepOffCall } from './positionHintText.js';
import {
  formatPositionAge,
  POSITION_AGE_NOTICE_ENV,
  positionAgeNoticeHours,
} from '../config/positionAgeNoticeConfig.js';

/**
 * THE ONE SENTENCE. Null when there is no position to age, when the session is at TRUNK
 * (an origin='trunk' row is provenance, not somewhere the writer is standing — see
 * branchPosition.ts), or when the position is younger than the threshold.
 *
 * Every write path renders this through the same function so the text cannot drift between
 * task_create / decision_record (positionalResponseLines) and context_store (which composes
 * its own response). The structured report carries the same string as `ageNotice`.
 */
export function positionAgeNotice(
  position: BranchPosition | null,
  nowMs: number = Date.now()
): string | null {
  if (!position || position.origin === 'trunk') return null;
  const opened = position.openedAt instanceof Date
    ? position.openedAt.getTime()
    : new Date(position.openedAt as unknown as string).getTime();
  if (!Number.isFinite(opened)) return null;
  const ageMs = nowMs - opened;
  const thresholdMs = positionAgeNoticeHours() * 3_600_000;
  if (ageMs <= thresholdMs) return null;
  return (
    `Position opened ${formatPositionAge(ageMs)} ago on ${position.spineType} ` +
    `${position.spineId.substring(0, 8)} — ${stepOffCall()} if this is stale ` +
    `(notice after ${positionAgeNoticeHours()}h; ${POSITION_AGE_NOTICE_ENV}).`
  );
}
