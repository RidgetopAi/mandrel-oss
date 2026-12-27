/**
 * LOG FORMAT — how the mcp-server logger writes CONSOLE lines (mandrel-refactor
 * W0.1 slice 1).
 *
 * `text` (default) keeps today's console line byte-for-byte:
 *   `<ISO timestamp> <LEVEL padded to 5> [<first 8 of correlation id>] <component>::<op> - <msg>`
 * `json` writes ONE compact JSON.stringify(entry) object per console line, so a log shipper can
 * parse it and key on `correlationId`.
 *
 * The FILE sink is deliberately NOT governed by this setting: it is always compact
 * JSON.stringify (the deploy-side capacity check greps those files for `"level":"error"` and
 * `"code":"53300"`).
 *
 * env: MANDREL_LOG_FORMAT = text | json   (default text; anything else falls back to text)
 */

export type LogFormat = 'text' | 'json';
export const LOG_FORMATS = ['text', 'json'] as const;

/** Read a string-enum env var (case-insensitive), falling back on missing/unknown. */
function envEnum<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw.trim() === '') return fallback;
  const s = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(s) ? (s as T) : fallback;
}

/**
 * Console line format. Read at call time (not module load) so it is live-flippable and
 * unit-testable without a module reload.
 */
export function currentLogFormat(): LogFormat {
  return envEnum('MANDREL_LOG_FORMAT', LOG_FORMATS, 'text');
}
