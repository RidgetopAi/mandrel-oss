/**
 * Session sweep WINDOWS contract — pins WHICH window each sweep call reads.
 * Drives the REAL SessionTimeoutService against a REAL Postgres. SESSION_CONFIG windows are set
 * here explicitly (and restored afterEach), and every session is placed BETWEEN the windows a
 * wrong argument would confuse, so the verdict depends on the argument itself:
 *
 *   closer (actor mode, hardCapSec 1h, absoluteCapSec 1d):
 *     ACTIVE, started 2h ago, activity 60s ago  — past hardCap, inside absoluteCap → stays active
 *     ACTIVE, started 2d ago                     — past absoluteCap                 → ended
 *     DORMANT, idle 2h                           — past hardCap                     → ended
 *     DORMANT, idle 10min                        — inside hardCap                   → stays dormant
 *   a swapped (hardCap, absoluteCap) pair ends the 2h-old active session; a zero window ends
 *   the 10-minute dormant one.
 *
 *   idle reaper (legacy mode, idleTimeoutSec 1h), via manualCheck AND the periodic checkTimeouts:
 *     idle 10min → stays active;  idle 2h → inactive.
 *   a zero idle window reaps the 10-minute session.
 *
 * sessionDormantLifecycle.contract.test.ts places its closer/reaper cases past BOTH windows, so
 * it cannot see these arguments; this file can.
 */

import { describe, test, expect, afterAll, beforeAll, afterEach } from 'vitest';

import { db } from '../config/database.js';
import { SessionTimeoutService } from '../services/sessionTimeout.js';
import { SessionLifecycleService } from '../services/session/domain/lifecycle/SessionLifecycleService.js';
import { SessionTracker } from '../services/session/SessionTracker.js';
import { ActiveSessionStore } from '../services/session/state/ActiveSessionStore.js';
import { SESSION_CONFIG } from '../config/sessionConfig.js';

const STAMP = Date.now();
const HOUR = 3600;
const DAY = 86400;

let projectId: string;
const createdSessionIds: string[] = [];
const createdActors: string[] = [];

/** The periodic idle sweep is private; reached the way reaperAlertScript.test.ts reaches it. */
const checkTimeouts = () =>
  (SessionTimeoutService as unknown as { checkTimeouts: () => Promise<void> }).checkTimeouts();

function track(id: string): string {
  if (!createdSessionIds.includes(id)) createdSessionIds.push(id);
  return id;
}

/** Set last_activity_at to `activityAgeSec` ago and started_at to `startedAgeSec` ago. */
async function backdate(sessionId: string, activityAgeSec: number, startedAgeSec: number): Promise<void> {
  await db.query(
    `UPDATE sessions
       SET last_activity_at = CURRENT_TIMESTAMP - ($2 || ' seconds')::interval,
           started_at       = CURRENT_TIMESTAMP - ($3 || ' seconds')::interval
     WHERE id = $1`,
    [sessionId, String(activityAgeSec), String(startedAgeSec)]
  );
}

async function rowOf(sessionId: string): Promise<{ status: string; ended_at: Date | null }> {
  const r = await db.query('SELECT status, ended_at FROM sessions WHERE id = $1', [sessionId]);
  return r.rows[0];
}

async function actorSession(label: string): Promise<string> {
  const actor = `sweepwin-${label}-${STAMP}`;
  createdActors.push(actor);
  return track(
    await SessionLifecycleService.ensureSessionForActor({
      actor,
      connectionId: `sweepwin-c-${label}-${STAMP}`,
      projectId,
      creationReason: 'automatic-write',
    })
  );
}

async function legacySession(label: string): Promise<string> {
  return track(
    await SessionTracker.startSession(
      projectId, undefined, undefined, undefined, undefined, undefined, undefined,
      `sweepwin-legacy-${label}-${STAMP}`, `sweepwin-legacy-title-${label}-${STAMP}`
    )
  );
}

const saved = {
  mode: SESSION_CONFIG.resolverMode,
  idleTimeoutSec: SESSION_CONFIG.idleTimeoutSec,
  hardCapSec: SESSION_CONFIG.hardCapSec,
  absoluteCapSec: SESSION_CONFIG.absoluteCapSec,
};

afterEach(() => {
  SESSION_CONFIG.resolverMode = saved.mode;
  SESSION_CONFIG.idleTimeoutSec = saved.idleTimeoutSec;
  SESSION_CONFIG.hardCapSec = saved.hardCapSec;
  SESSION_CONFIG.absoluteCapSec = saved.absoluteCapSec;
  ActiveSessionStore.clearAll();
});

beforeAll(async () => {
  const r = await db.query(
    `INSERT INTO projects (name, description) VALUES ($1, $2) RETURNING id`,
    [`QA-SweepWindows-${STAMP}`, 'Session sweep windows contract test']
  );
  projectId = r.rows[0].id;
});

afterAll(async () => {
  if (createdActors.length > 0) {
    await db.query('DELETE FROM session_pins WHERE actor = ANY($1::text[])', [createdActors]);
  }
  if (createdSessionIds.length > 0) {
    await db.query('DELETE FROM session_pins WHERE session_id = ANY($1::uuid[])', [createdSessionIds]);
    await db.query('DELETE FROM analytics_events WHERE session_id = ANY($1::uuid[])', [createdSessionIds]);
    await db.query('DELETE FROM sessions WHERE id = ANY($1::uuid[])', [createdSessionIds]);
  }
  await db.query('DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)', [projectId]);
  await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('closer — each cap is read from its own window (hardCap 1h, absoluteCap 1d)', () => {
  test('active started 2h ago stays; active started 2d ago ends; dormant idle 2h ends; dormant idle 10min stays', async () => {
    SESSION_CONFIG.resolverMode = 'actor';
    SESSION_CONFIG.hardCapSec = HOUR;
    SESSION_CONFIG.absoluteCapSec = DAY;

    // Past the hard cap by age, but hardCap applies to DORMANT idle time only, and 2h < absoluteCap.
    const activeRecent = await actorSession('active-2h');
    await backdate(activeRecent, 60, 2 * HOUR);
    // Past the absolute cap, with recent activity — only absoluteCap can catch it.
    const activeOld = await actorSession('active-2d');
    await backdate(activeOld, 60, 2 * DAY);
    // Dormant, idle past hardCap (started inside absoluteCap, so only hardCap can catch it).
    const dormantLong = await actorSession('dormant-2h');
    await db.query(`UPDATE sessions SET status = 'dormant' WHERE id = $1`, [dormantLong]);
    await backdate(dormantLong, 2 * HOUR, 2 * HOUR);
    // Dormant, idle inside hardCap — must survive.
    const dormantShort = await actorSession('dormant-10m');
    await db.query(`UPDATE sessions SET status = 'dormant' WHERE id = $1`, [dormantShort]);
    await backdate(dormantShort, 600, 600);

    const closed = await SessionTimeoutService.runCloser();
    expect(closed).toBeGreaterThanOrEqual(2);

    const a = await rowOf(activeRecent);
    expect(a.status).toBe('active');
    expect(a.ended_at).toBeNull();

    const b = await rowOf(activeOld);
    expect(b.status).toBe('ended');
    expect(b.ended_at).not.toBeNull();

    const c = await rowOf(dormantLong);
    expect(c.status).toBe('ended');
    expect(c.ended_at).not.toBeNull();

    const d = await rowOf(dormantShort);
    expect(d.status).toBe('dormant');
    expect(d.ended_at).toBeNull();
  });
});

describe('idle reaper — reads idleTimeoutSec (1h) on both call paths', () => {
  test('manualCheck: idle 10min stays active, idle 2h becomes inactive', async () => {
    SESSION_CONFIG.resolverMode = 'legacy';
    SESSION_CONFIG.idleTimeoutSec = HOUR;

    const fresh = await legacySession('manual-10m');
    await backdate(fresh, 600, 600);
    const stale = await legacySession('manual-2h');
    await backdate(stale, 2 * HOUR, 2 * HOUR);

    const reaped = await SessionTimeoutService.manualCheck();
    expect(reaped).toBeGreaterThanOrEqual(1);

    const f = await rowOf(fresh);
    expect(f.status).toBe('active');
    expect(f.ended_at).toBeNull();
    const s = await rowOf(stale);
    expect(s.status).toBe('inactive');
    expect(s.ended_at).not.toBeNull();
  });

  test('periodic checkTimeouts: idle 10min stays active, idle 2h becomes inactive', async () => {
    SESSION_CONFIG.resolverMode = 'legacy';
    SESSION_CONFIG.idleTimeoutSec = HOUR;

    const fresh = await legacySession('periodic-10m');
    await backdate(fresh, 600, 600);
    const stale = await legacySession('periodic-2h');
    await backdate(stale, 2 * HOUR, 2 * HOUR);

    await checkTimeouts();

    const f = await rowOf(fresh);
    expect(f.status).toBe('active');
    expect(f.ended_at).toBeNull();
    const s = await rowOf(stale);
    expect(s.status).toBe('inactive');
    expect(s.ended_at).not.toBeNull();
  });
});
