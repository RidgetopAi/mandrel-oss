/**
 * LOG RETENTION — how long the mcp-server file logger keeps ROTATED log files (mandrel-refactor
 * W0.1-B). Before this, the logger kept the 10 newest rotated files (10 MB each), which on prod
 * was about 14.5 hours of history. Retention is now by AGE, with a byte ceiling as the backstop.
 *
 * Rotated files are gzip-compressed. On every rotation the logger deletes rotated logger files
 * older than the retention window, then the oldest rotated files until the rotated total fits
 * under the byte ceiling. It never touches the active log file or any file that does not match
 * the logger's own rotated-file name.
 */

/** Read a positive-integer env var, falling back to `fallback` on missing/garbage. */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

/** Days of rotated log files to keep; rotated files older than this are deleted at the next rotation. */
export function logRetentionDays(): number {
  return envInt('MANDREL_LOG_RETENTION_DAYS', 7);
}

/** Ceiling, in megabytes, on the total size of rotated log files; the oldest go first once it is exceeded. */
export function logRetentionMaxMb(): number {
  return envInt('MANDREL_LOG_RETENTION_MAX_MB', 1024);
}
