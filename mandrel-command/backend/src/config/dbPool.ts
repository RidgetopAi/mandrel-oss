/**
 * dbPool (Command backend) — the named home for the two Postgres pools' sizing.
 *
 * The backend builds two product pools: the exported `db` in database/connection.ts
 * (the admin-tool pool) and the pool BackendPoolManager.initialize builds in
 * database/poolManager.ts (the service pool). Both read the same two operator knobs
 * the MCP server reads, so one pin bounds every program that shares a database:
 *
 *   DATABASE_POOL_MAX              ceiling on connections per pool
 *   DATABASE_POOL_IDLE_TIMEOUT_MS  how long an idle client lives before it is reaped
 *
 * A value that is not a positive integer (unset, empty, 'abc', '0', '-3', '2.5')
 * falls back to the default. The idle-timeout rule matters most: pg-pool treats a
 * NaN or 0 idleTimeoutMillis as "never reap".
 */

export const DB_POOL_DEFAULTS = {
  /** Admin pool (database/connection.ts) connection ceiling. */
  adminMax: 10,
  /** Service pool (database/poolManager.ts) connection ceiling. */
  serviceMax: 15,
  /** Service pool connections kept warm (capped at its max). */
  serviceMin: 3,
  /** Idle client lifetime, ms, for both pools. */
  idleTimeoutMillis: 30000,
} as const;

/** Strict positive-integer reader: anything else yields the fallback. */
function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return fallback;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export interface DbPoolSettings {
  max: number;
  idleTimeoutMillis: number;
}

export interface ServiceDbPoolSettings extends DbPoolSettings {
  min: number;
}

/** Settings for the exported `db` pool in database/connection.ts. */
export function adminPoolSettings(): DbPoolSettings {
  return {
    max: positiveIntFromEnv('DATABASE_POOL_MAX', DB_POOL_DEFAULTS.adminMax),
    idleTimeoutMillis: positiveIntFromEnv(
      'DATABASE_POOL_IDLE_TIMEOUT_MS',
      DB_POOL_DEFAULTS.idleTimeoutMillis
    ),
  };
}

/** Settings for the pool BackendPoolManager.initialize builds; min never exceeds max. */
export function servicePoolSettings(): ServiceDbPoolSettings {
  const max = positiveIntFromEnv('DATABASE_POOL_MAX', DB_POOL_DEFAULTS.serviceMax);
  return {
    max,
    min: Math.min(DB_POOL_DEFAULTS.serviceMin, max),
    idleTimeoutMillis: positiveIntFromEnv(
      'DATABASE_POOL_IDLE_TIMEOUT_MS',
      DB_POOL_DEFAULTS.idleTimeoutMillis
    ),
  };
}
