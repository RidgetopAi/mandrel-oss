/**
 * CONNECTION PRESENCE — server-side proof-of-life for a client that CONNECTS
 * (builds on the heartbeat of an earlier change).
 *
 * WHY SERVER-SIDE. A session used to start on an actor's first CONTENT write, so an external
 * agent (Amp, a Claude.ai connector, the coordinator's subagents) was invisible until it wrote and never
 * heartbeated: an LLM agent has no timers and goes silent through long tool runs, so a
 * "heartbeat every 60s" instruction is not trustworthy. The streamable /mcp transport already
 * sees every request on the connection, so presence is derived there:
 *
 *   initialize (+X-Actor-ID)  → the transport opens/reattaches the actor's session (the SAME
 *                               resolver content writes use — routes/index.ts
 *                               resolveOrCreateSession — so a later write lands in the SAME row).
 *   every authenticated req   → `beat()` stamps last_heartbeat_at, THROTTLED here to one write
 *                               per session per SESSION_CONFIG.heartbeatMinIntervalSec.
 *   DELETE / expiry           → `closeConnection()` ends a session this CONNECT minted when no
 *                               other connection still holds it; otherwise it only stops beating.
 *   silence                   → a presence beat is NOT an explicit heartbeat: it stamps
 *                               last_heartbeat_at only, so silence reads DORMANT, never LOST; and
 *                               `sweepConnectedIdle()` ends presence-only sessions idle past
 *                               SESSION_CONFIG.connectedIdleEndSec so idle connections do not pile up.
 *
 * The flat /mcp/tools/* surface never reaches this module: health probes and deploy smokes use
 * it and must stay noise-free.
 *
 * This file is DB-only on purpose (no import of routes/): the transport resolves the session
 * (it must share the write path's resolver) and hands the id here.
 */

import { db } from '../../config/database.js';
import { logger } from '../../utils/logger.js';
import { SESSION_CONFIG } from '../../config/sessionConfig.js';
import { readSessionCloseRow, readConnectedIdleSessions } from '../../repos/connectionPresenceRepo.js';
import { SessionRepo } from './infra/db/SessionRepo.js';
import { SessionLifecycleService } from './domain/lifecycle/SessionLifecycleService.js';

/** sessionId -> epoch ms of the last heartbeat WRITE this process issued for it. */
const lastBeatBySession = new Map<string, number>();
/** Soft cap before the throttle map sweeps entries that can no longer suppress anything. */
const THROTTLE_MAP_SOFT_CAP = 10_000;

export interface ConnectionPresenceStats {
  /** beat() calls. */
  considered: number;
  /** Suppressed: a heartbeat for the session was already written inside the throttle window. */
  suppressedByThrottle: number;
  /** `UPDATE sessions SET last_heartbeat_at` statements actually issued. */
  issued: number;
}
const stats: ConnectionPresenceStats = { considered: 0, suppressedByThrottle: 0, issued: 0 };

export type BeatResult = 'recorded' | 'throttled' | 'ended' | 'not_found' | 'error';

/**
 * Heartbeat `sessionId` on behalf of a live connection. Throttled in RAM; never throws (a
 * liveness stamp must not be able to fail a request). 'ended' / 'not_found' tell the caller
 * its session is gone so it can re-resolve instead of beating a dead row forever.
 */
export async function beat(sessionId: string, now: number = Date.now()): Promise<BeatResult> {
  stats.considered += 1;
  const last = lastBeatBySession.get(sessionId);
  if (last !== undefined && now - last < SESSION_CONFIG.heartbeatMinIntervalSec * 1000) {
    stats.suppressedByThrottle += 1;
    return 'throttled';
  }
  // Claim the window BEFORE the await so concurrent requests on one connection cannot each
  // pass the check (20 parallel requests must produce one write).
  lastBeatBySession.set(sessionId, now);
  if (lastBeatBySession.size > THROTTLE_MAP_SOFT_CAP) sweepThrottleMap(now);
  try {
    stats.issued += 1;
    const res = await SessionRepo.recordHeartbeat(sessionId, 'presence');
    if (res.result !== 'recorded') {
      lastBeatBySession.delete(sessionId);
      return res.result;
    }
    return 'recorded';
  } catch (error) {
    // Do not leave the window claimed on failure: the next request should retry.
    lastBeatBySession.delete(sessionId);
    logger.warn('connection presence heartbeat failed', {
      metadata: { sessionId, error: (error as Error)?.message },
    });
    return 'error';
  }
}

function sweepThrottleMap(now: number): void {
  const ttl = SESSION_CONFIG.heartbeatMinIntervalSec * 1000;
  for (const [sid, t] of lastBeatBySession) if (now - t >= ttl) lastBeatBySession.delete(sid);
}

export type CloseResult = 'ended' | 'kept-held-elsewhere' | 'kept-not-connect-session' | 'already-gone' | 'error';

/**
 * A connection is going away (transport DELETE / MCP-session expiry). End the session iff it
 * was minted by a CONNECT (creation_reason='connect') and no other live connection holds it
 * (`heldElsewhere`, computed by the transport from its own session map). Otherwise do nothing
 * to the row — the connection simply stops heartbeating and QUIET → LOST applies.
 * Writes nothing but the standard end-of-session finalize. Never throws.
 */
export async function closeConnection(sessionId: string, heldElsewhere: boolean): Promise<CloseResult> {
  lastBeatBySession.delete(sessionId);
  if (heldElsewhere) return 'kept-held-elsewhere';
  try {
    const rows = await readSessionCloseRow(db, sessionId);
    if (rows.length === 0 || rows[0].ended_at) return 'already-gone';
    if (rows[0].creation_reason !== 'connect') return 'kept-not-connect-session';
    await SessionLifecycleService.endSession(sessionId);
    return 'ended';
  } catch (error) {
    logger.warn('connection presence close failed', {
      metadata: { sessionId, error: (error as Error)?.message },
    });
    return 'error';
  }
}

/**
 * Presence-only sessions (creation_reason='connect', never any content write) with no
 * heartbeat/activity for connectedIdleEndSec are ENDED through the standard finalize. A session
 * that has any write is never touched here — it follows the normal idle lifecycle. Returns the
 * ended ids. Never throws.
 */
export async function sweepConnectedIdle(): Promise<string[]> {
  try {
    const rows = await readConnectedIdleSessions(db, String(SESSION_CONFIG.connectedIdleEndSec));
    const ended: string[] = [];
    for (const row of rows) {
      try {
        await SessionLifecycleService.endSession(row.id);
        lastBeatBySession.delete(row.id);
        ended.push(row.id);
      } catch (error) {
        logger.warn('connected-idle end failed', { metadata: { sessionId: row.id, error: (error as Error)?.message } });
      }
    }
    if (ended.length) logger.info(`🔌 Ended ${ended.length} idle connected-only session(s)`);
    return ended;
  } catch (error) {
    logger.error('❌ connected-idle sweep failed', error as Error);
    return [];
  }
}

export function getConnectionPresenceStats(): ConnectionPresenceStats {
  return { ...stats };
}

/** Test seam: reset throttle state + counters. */
export function resetConnectionPresenceForTests(): void {
  lastBeatBySession.clear();
  stats.considered = 0;
  stats.suppressedByThrottle = 0;
  stats.issued = 0;
}
