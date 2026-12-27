/**
 * session heartbeat — contract test (Sessions live 1/4).
 * Drives the REAL tool through routeExecutor against a REAL Postgres.
 *
 * PROVES (done-when 1):
 *   - on an OPEN session, heartbeat sets last_heartbeat_at and does NOT bump content
 *     activity (last_activity_at / activity_count / status byte-identical);
 *   - on an ENDED session it is refused with a NAMED error and the row is UNCHANGED
 *     (repo level: 'ended'; tool level: a named code, nothing written);
 *   - it never starts a session (no open session → no_open_session, zero rows minted);
 *   - the gateway path (session.heartbeat) and the flat op resolve to the same handler.
 */
import { describe, test, expect, afterAll, beforeAll } from 'vitest';

import { db } from '../config/database.js';
import { routeExecutorInProject } from './helpers/routeExecutorInProject.js';
import { SessionTracker } from '../services/session/SessionTracker.js';
import { SessionRepo } from '../services/session/infra/db/SessionRepo.js';
import { OP_REGISTRY } from '../config/opRegistry.js';

// The fixture project is each call's current project (see routeExecutorInProject).
const routeExecutor = routeExecutorInProject(() => projectId);

const STAMP = Date.now();
let projectId: string;
const created: string[] = [];
const actor = `hb-actor-${STAMP}`;

const hb = (ctx: { connectionId?: string; actor?: string }) => routeExecutor('session_heartbeat', {}, ctx);

async function makeSession(conn: string): Promise<string> {
  const id = await SessionTracker.startSession(
    projectId, undefined, undefined, undefined, undefined, undefined, undefined, conn, actor
  );
  created.push(id);
  return id;
}
const rowOf = async (id: string) =>
  (await db.query('SELECT * FROM sessions WHERE id = $1', [id])).rows[0];

beforeAll(async () => {
  const r = await db.query(`INSERT INTO projects (name, description) VALUES ($1, $2) RETURNING id`,
    [`QA-Heartbeat-${STAMP}`, 'session heartbeat test']);
  projectId = r.rows[0].id;
});

afterAll(async () => {
  if (created.length) {
    await db.query('DELETE FROM analytics_events WHERE session_id = ANY($1::uuid[])', [created]);
    await db.query('DELETE FROM sessions WHERE id = ANY($1::uuid[])', [created]);
  }
  await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('session heartbeat', () => {
  test('registry: session_heartbeat is the gateway session.heartbeat write op', () => {
    const op = OP_REGISTRY.find((o) => o.opId === 'session_heartbeat')!;
    expect(op).toMatchObject({ kind: 'gateway', gateway: 'session', action: 'heartbeat', effect: 'write' });
  });

  test('open session: sets last_heartbeat_at and does NOT bump content activity', async () => {
    const conn = `conn-hb-1-${STAMP}`;
    const s = await makeSession(conn);
    // Pin content activity to a distinctive past instant so any bump is unmistakable.
    await db.query(
      `UPDATE sessions SET last_activity_at = now() - interval '2 hours', activity_count = 7 WHERE id = $1`, [s]);
    const before = await rowOf(s);
    expect(before.last_heartbeat_at).toBeNull();

    const resp = await hb({ connectionId: conn, actor });
    expect(resp.isError).not.toBe(true);
    expect(resp.structuredContent).toMatchObject({ ok: true, action: 'heartbeat', sessionId: s });

    const after = await rowOf(s);
    expect(after.last_heartbeat_at).not.toBeNull();
    expect(Date.now() - new Date(after.last_heartbeat_at).getTime()).toBeLessThan(60_000);
    // CONTENT ACTIVITY UNTOUCHED.
    expect(after.last_activity_at).toEqual(before.last_activity_at);
    expect(after.activity_count).toBe(before.activity_count);
    expect(after.status).toBe(before.status);
    expect(after.ended_at).toBeNull();
  });

  test('ended session: repo refuses with "ended" and the row is unchanged', async () => {
    const s = await makeSession(`conn-hb-2-${STAMP}`);
    await SessionTracker.endSession(s);
    const before = await rowOf(s);
    expect(before.ended_at).not.toBeNull();

    const res = await SessionRepo.recordHeartbeat(s);
    expect(res.result).toBe('ended');
    expect(await rowOf(s)).toEqual(before);
  });

  test('unknown session id: repo reports not_found', async () => {
    const res = await SessionRepo.recordHeartbeat('00000000-0000-4000-8000-000000000000');
    expect(res.result).toBe('not_found');
  });

  test('ended session via the tool: refused with a NAMED error code, row unchanged, nothing reopened', async () => {
    const conn = `conn-hb-3-${STAMP}`;
    const s = await makeSession(conn);
    await SessionTracker.endSession(s);
    const before = await rowOf(s);

    const resp = await hb({ connectionId: conn, actor: `${actor}-other` });
    expect(resp.isError).toBe(true);
    expect(['no_open_session', 'session_ended']).toContain(resp.structuredContent?.error);
    expect(resp.structuredContent?.ok).toBe(false);
    expect(await rowOf(s)).toEqual(before);
  });

  test('never starts a session: no open session → no_open_session and zero rows minted', async () => {
    const conn = `conn-hb-none-${STAMP}`;
    const n0 = (await db.query('SELECT count(*)::int AS n FROM sessions WHERE connection_id = $1', [conn])).rows[0].n;
    const resp = await hb({ connectionId: conn, actor: `${actor}-none` });
    expect(resp.isError).toBe(true);
    expect(resp.structuredContent).toMatchObject({ ok: false, error: 'no_open_session' });
    const n1 = (await db.query('SELECT count(*)::int AS n FROM sessions WHERE connection_id = $1', [conn])).rows[0].n;
    expect(n1).toBe(n0);
  });
});
