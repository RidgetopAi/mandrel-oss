/**
 * Unit-of-work pool guard setting.
 *
 * A unit of work (the unit-of-work module under infra/db) holds ONE checked-out connection for its whole
 * duration. Using the process pool `db` from inside it takes a SECOND connection, and with
 * enough concurrent units of work every connection is held by a unit waiting for another:
 * a self-deadlock. The detector in infra/db/poolScopeGuard.ts finds such uses.
 *
 * This module is a config leaf: it imports nothing from the app. The value is read at EACH
 * detection (not at import), so a test or an operator-driven reload takes effect at once.
 */

/** What the detector does when the process pool is used inside a unit of work. */
export const UOW_POOL_GUARD_MODES = ['count', 'throw'] as const;
export type UowPoolGuardMode = (typeof UOW_POOL_GUARD_MODES)[number];

/** The default: count and log the use, but let it run. */
export const DEFAULT_UOW_POOL_GUARD_MODE: UowPoolGuardMode = 'count';

function envEnum<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw === '') return fallback;
  const v = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

export const uowPoolGuardConfig = {
  /**
   * mode — what happens when the process pool is used (a query, or a connection checked out) inside a unit of work. `count` (default) counts and logs the use and lets it run; `throw` refuses it, so the self-deadlock cannot happen. Read at each use. Env: MANDREL_UOW_POOL_GUARD.
   */
  get mode(): UowPoolGuardMode {
    return envEnum<UowPoolGuardMode>('MANDREL_UOW_POOL_GUARD', UOW_POOL_GUARD_MODES, DEFAULT_UOW_POOL_GUARD_MODE);
  },
};
