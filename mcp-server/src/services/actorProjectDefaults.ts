/**
 * ACTOR PROJECT KEY — the one rule for the handle a caller's actor maps to in principal-keyed
 * current-project state (principal_project_state key_kind 'handle').
 *
 * THE KEY RULE lives in exactly one place (actorProjectKey below), used by BOTH the write
 * (project_switch) and the read (the scope ladder) so they cannot disagree:
 *   - normalize (normalizeActor — the same stamp-time normalization sessions use, so the
 *     actor keyed here equals the actor stamped on the session doing the writing);
 *   - REFUSE the anonymous/absent actor. 'anonymous' is itself a shared literal — keying
 *     state by it would rebuild the shared-slot defect one identity-layer up. An anonymous
 *     caller simply has no handle-keyed state.
 */

import { normalizeActor, ACTOR_ANONYMOUS } from '../config/actorRegistry.js';

/**
 * Derive the storage key for an actor, or null when the actor has NO handle-keyed state:
 * absent, blank, or the flagged shared `anonymous` fallback. Null never means a shared row.
 */
export function actorProjectKey(actor?: string | null): string | null {
  const normalized = normalizeActor(actor);
  if (!normalized || normalized === ACTOR_ANONYMOUS) return null;
  return normalized;
}
