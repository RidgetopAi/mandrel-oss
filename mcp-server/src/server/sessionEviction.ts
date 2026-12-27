/**
 * Session eviction policy for the remote MCP transport: which live session goes first, and the
 * per-connection limit that keeps one client from filling the server-wide session cap.
 */

// One client (a connection key: OAuth sub or static tenant + X-Connection-ID) that opens sessions
// without closing them must not be able to fill the global cap and push other clients' sessions
// out: past this many live sessions its OWN least-recently-used sessions are evicted first.
export const DEFAULT_MAX_SESSIONS_PER_CONNECTION = 8;

// Ids evicted for the connection limit are remembered (bounded, oldest forgotten first) so a request
// on one gets the re-initialize response instead of being transparently rehydrated — rehydrating would
// re-fill the connection's slots and evict its other sessions in turn.
const MAX_CONNECTION_LIMIT_TOMBSTONES = 1024;

/** Bounded, insertion-ordered set of session ids; the oldest is forgotten first once full. */
export class EvictedIdMemory {
  private readonly ids = new Set<string>();
  constructor(private readonly max = MAX_CONNECTION_LIMIT_TOMBSTONES) {}
  add(id: string): void {
    this.ids.add(id);
    if (this.ids.size > this.max) this.ids.delete(this.ids.values().next().value as string);
  }
  has(id: string): boolean {
    return this.ids.has(id);
  }
}

/** Why a live session was evicted; named in the eviction INFO log line. */
export type EvictionReason = 'idle' | 'connection-limit' | 'global-cap';

/** MCP_MAX_SESSIONS_PER_CONNECTION — a positive integer, else the default. Read once at startup. */
export function resolveMaxSessionsPerConnection(): number {
  const raw = process.env.MCP_MAX_SESSIONS_PER_CONNECTION;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_SESSIONS_PER_CONNECTION;
}

/**
 * The least-recently-used session among those matching `include` (all, by default), with how many
 * matched. Ties go to the earliest-inserted session.
 */
export function leastRecentlyUsed<T extends { lastActivity: number }>(
  sessions: Map<string, T>,
  include: (entry: T) => boolean = () => true
): { sid?: string; entry?: T; count: number } {
  let sid: string | undefined;
  let found: T | undefined;
  let count = 0;
  for (const [id, entry] of sessions) {
    if (!include(entry)) continue;
    count++;
    if (!found || entry.lastActivity < found.lastActivity) {
      sid = id;
      found = entry;
    }
  }
  return { sid, entry: found, count };
}
