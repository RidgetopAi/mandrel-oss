/**
 * Bound-connection session resume — contract test.
 *
 * THE BUG (Amp r7): a client bound by X-Mandrel-Project to project P resumed its actor's open
 * session that lives in project Q, so its writes landed in P but were ATTRIBUTED to a Q session
 * (Q's session count moved, P's Sessions page never showed the worker).
 *
 * Drives the REAL action-gate resolve (routes/index.resolveOrCreateSession → ensureSessionForActor
 * → resolveSession → SessionRepo SQL) against REAL Postgres, under the REAL ambient project
 * binding (runWithProjectScope({projectBinding})), in resolver modes 'actor' and 'connection'.
 *   (1) bound to P, same actor has an open session in Q → resolves/creates a session whose
 *       project is P; Q's session is untouched (context count unchanged);
 *   (1b) a bound reconnect then RESUMES that P session (no second P row);
 *   (2) unbound reconnect by the same actor still resumes that actor's open session (as before);
 *   explicit session id naming a Q session is also refused for a P-bound caller.
 */
import { describe, test, expect, afterAll, beforeAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { SESSION_CONFIG } from '../config/sessionConfig.js';
import { ActiveSessionStore } from '../services/session/state/ActiveSessionStore.js';
import { SessionLifecycleService } from '../services/session/domain/lifecycle/SessionLifecycleService.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { resolveOrCreateSession } from '../routes/index.js';

const STAMP = Date.now();
let pidP: string;
let pidQ: string;
const sessionIds: string[] = [];
const actors: string[] = [];
const savedMode = SESSION_CONFIG.resolverMode;

afterEach(() => {
  SESSION_CONFIG.resolverMode = savedMode;
  ActiveSessionStore.clearAll();
});

beforeAll(async () => {
  pidP = (await db.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [`QA-Bound-P-${STAMP}`])).rows[0].id;
  pidQ = (await db.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [`QA-Bound-Q-${STAMP}`])).rows[0].id;
});

afterAll(async () => {
  await db.query('DELETE FROM contexts WHERE session_id = ANY($1::uuid[])', [sessionIds]);
  await db.query('DELETE FROM analytics_events WHERE session_id = ANY($1::uuid[])', [sessionIds]);
  await db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [[pidP, pidQ]]);
  await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[pidP, pidQ]]);
});

/** Open an actor's session in project Q directly (the pre-existing "other project" session). */
async function openSessionInQ(actor: string, connectionId: string | null = null): Promise<string> {
  actors.push(actor);
  const r = await db.query(
    `INSERT INTO sessions (project_id, agent_type, started_at, last_activity_at, status, actor, connection_id)
     VALUES ($1, 'AI Model', now(), now(), 'active', $2, $3) RETURNING id`,
    [pidQ, actor, connectionId]
  );
  sessionIds.push(r.rows[0].id);
  return r.rows[0].id;
}

/** The action-gate resolve under an ambient binding (or none), as the HTTP route would run it. */
async function gate(actor: string, conn: string, binding?: string): Promise<string> {
  ActiveSessionStore.clearAll(); // fresh connection: resolution must go by actor, not RAM cache
  const id = await runWithProjectScope(
    { connectionId: conn, actor, projectBinding: binding, declaredConnectionId: conn },
    () => resolveOrCreateSession('context_store', conn, actor, 'automatic-write')
  );
  sessionIds.push(id);
  return id;
}

const projectOf = async (sid: string) =>
  (await db.query('SELECT project_id FROM sessions WHERE id = $1', [sid])).rows[0]?.project_id;
const ctxCount = async (sid: string) =>
  (await db.query('SELECT count(*)::int n FROM contexts WHERE session_id = $1', [sid])).rows[0].n;

describe.each(['legacy', 'actor', 'connection'] as const)('reconnect on the SAME connection id, mode %s', (mode) => {
  test('bound to P reusing the connection id of an open Q session resolves a P session; Q untouched', async () => {
    SESSION_CONFIG.resolverMode = mode;
    const actor = `bound-conn-${mode}-${STAMP}`;
    const conn = `cc-${mode}-${STAMP}`;
    const q = await openSessionInQ(actor, conn);

    const sid = await gate(actor, conn, pidP);
    expect(sid).not.toBe(q);
    expect(await projectOf(sid)).toBe(pidP);
    expect(await ctxCount(q)).toBe(0);
    // Q's session is still open (released from the connection, not ended)
    const qRow = (await db.query('SELECT ended_at FROM sessions WHERE id = $1', [q])).rows[0];
    expect(qRow.ended_at).toBeNull();
    // a bound reconnect resumes the same P session
    expect(await gate(actor, conn, pidP)).toBe(sid);
  });

  test('unbound reconnect on the same connection id still resumes the open session', async () => {
    SESSION_CONFIG.resolverMode = mode;
    const actor = `unbound-conn-${mode}-${STAMP}`;
    const conn = `cu-${mode}-${STAMP}`;
    const q = await openSessionInQ(actor, conn);
    expect(await gate(actor, conn, undefined)).toBe(q);
  });
});

describe.each(['actor', 'connection'] as const)('resolver mode %s', (mode) => {
  test('(1) bound to P never attaches to the same actor\'s open session in Q', async () => {
    SESSION_CONFIG.resolverMode = mode;
    const actor = `bound-1-${mode}-${STAMP}`;
    const conn = `c1-${mode}-${STAMP}`;
    const q = await openSessionInQ(actor);

    const sid = await gate(actor, conn, pidP);
    expect(sid).not.toBe(q);
    expect(await projectOf(sid)).toBe(pidP);

    // the write the gate's session would receive lands in P's session; Q's count is unchanged
    await db.query(
      `INSERT INTO contexts (project_id, session_id, context_type, content) VALUES ($1, $2, 'note', 'bound write')`,
      [pidP, sid]
    );
    expect(await ctxCount(q)).toBe(0);
    expect(await ctxCount(sid)).toBe(1);

    // (1b) a bound reconnect RESUMES the P session — no second P row minted
    const again = await gate(actor, conn, pidP);
    expect(again).toBe(sid);
    const n = (await db.query(`SELECT count(*)::int n FROM sessions WHERE actor=$1 AND project_id=$2`, [actor, pidP])).rows[0].n;
    expect(n).toBe(1);
  });

  test('(2) unbound reconnect by the same actor still resumes its open session', async () => {
    SESSION_CONFIG.resolverMode = mode;
    const actor = `bound-2-${mode}-${STAMP}`;
    const conn = `c2-${mode}-${STAMP}`;
    // mode 'connection' keys by (actor, connection): the open Q session is this connection's own
    const q = await openSessionInQ(actor, mode === 'connection' ? conn : null);

    const sid = await gate(actor, conn, undefined);
    expect(sid).toBe(q);
    expect(await projectOf(sid)).toBe(pidQ);
  });

  test('an explicit session id naming a Q session is refused for a P-bound caller', async () => {
    SESSION_CONFIG.resolverMode = mode;
    const actor = `bound-3-${mode}-${STAMP}`;
    const q = await openSessionInQ(actor);
    const sid = await runWithProjectScope({ connectionId: `c3-${STAMP}`, actor, projectBinding: pidP }, () =>
      SessionLifecycleService.ensureSessionForActor({
        actor, connectionId: `c3-${STAMP}`, projectId: pidP, explicitSessionId: q, creationReason: 'automatic-write',
      })
    );
    sessionIds.push(sid);
    expect(sid).not.toBe(q);
    expect(await projectOf(sid)).toBe(pidP);
  });
});
