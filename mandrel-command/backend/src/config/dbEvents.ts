/**
 * dbEvents (Command backend) — the named home for the LISTEN-connection reconnect backoff.
 *
 * Delay before reconnect attempt n (0-based) is min(baseDelayMs * 2^n, maxDelayMs).
 * Defaults give 2s, 4s, 8s, 16s, 30s, 30s, ...
 */

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isNaN(parsed) || parsed <= 0 ? fallback : parsed;
}

export const DB_EVENTS_RECONNECT_CONFIG = {
  /** First reconnect delay after the LISTEN connection is lost. */
  baseDelayMs: intFromEnv('DB_EVENTS_RECONNECT_BASE_MS', 2000),
  /** Ceiling for the exponential backoff. */
  maxDelayMs: intFromEnv('DB_EVENTS_RECONNECT_MAX_MS', 30000),
} as const;
