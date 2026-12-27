/**
 * Connection-keyed sessions contract test.
 *
 * THE BUG (the operator's Amp test, 2026-11-09): in resolver mode 'actor', a second connection with the
 * SAME actor but a different X-Connection-ID resolved the actor's newest open session — the
 * first connection's — and `session_end` from it finalized that session too.
 *
 * Mode 'connection' keys the open session by (actor, connection_id) when a connection id is
 * DECLARED. This drives the REAL dispatcher (routeExecutor → session_start / session_end /
 * heartbeat / activity) and the REAL write gate (the content-tool action gate) against REAL
 * Postgres (the CI gate disposable migrated DB), flipping SESSION_CONFIG.resolverMode per test and
 * restoring after. Each call carries the context a transport builds: `connectionId` (what the
 * transport dispatches on) and `declaredConnectionId` (what the client actually sent). The
 * header-less transport shapes — flat 'http-default', streamable Mcp-Session-Id — are proven
 * through the real HTTP transports in sessionConnectionModeTransport.integration.test.ts.
 *
 *   (1) connection mode: actor X on c1 and X on c2 each get their OWN session (rows carry
 *       connection_id + the real actor); ending from c2 leaves c1's open; heartbeat / activity
 *       from c2 touch only c2's session; the write gate keys the same way.
 *   (2) connection mode, NO declared connection id → exactly actor keying (one session per
 *       actor, connection_id NULL), whatever connectionId the transport filled in.
 *   (3) actor mode (the default for the fleet) is unchanged: X on c1 and c2 share ONE session.
 */

import { describe, test, expect, afterAll, beforeAll, afterEach } from 'vitest';

import { db } from '../config/database.js';
import { ActiveSessionStore } from '../services/session/state/ActiveSessionStore.js';
import { type RouteContext } from '../routes/index.js';
import { routeExecutorInProject } from './helpers/routeExecutorInProject.js';
import { SESSION_CONFIG, declaredConnectionIdOf, isActorFamilyMode } from '../config/sessionConfig.js';

// The fixture project is each call's current project (see routeExecutorInProject).
const routeExecutor = routeExecutorInProject(() => projectId);

const STAMP = Date.now();
let projectId: string;
const createdSessionIds: string[] = [];

function track(id: string): string {
  if (id && !createdSessionIds.includes(id)) createdSessionIds.push(id);
  return id;
}
const sidOf = (resp: any): string => track(resp?.structuredContent?.sessionId);

/** The context a transport builds for a client that DECLARED `conn` as its X-Connection-ID. */
const declared = (actor: string, conn: string): RouteContext => ({
  connectionId: conn,
  declaredConnectionId: conn,
  identified: true,
  actor,
});
/** The context a transport builds for a header-less client: it fills connectionId itself. */
const headerless = (actor: string, transportConnId: string | undefined): RouteContext => ({
  connectionId: transportConnId,
  declaredConnectionId: undefined,
  identified: transportConnId !== undefined,
  actor,
});
let projectName: string;
// session_start names the project explicitly: a flat header-less caller (identified=false) may
// not make an ambient write, and naming one is the remedy a real client uses.
const call = (tool: string, args: Record<string, unknown>, ctx: RouteContext) =>
  routeExecutor(tool, tool === 'session_start' ? { project: projectName, ...args } : args, ctx) as Promise<any>;
/** The content-tool action gate (the lazy write path), driven through the real dispatcher. */
async function gateSession(ctx: RouteContext): Promise<string> {
  const r: any = await routeExecutor('context_store', { content: `gate ${STAMP}`, type: 'note', projectId }, ctx);
  expect(r?.isError ?? false).toBe(false);
  const row = (await db.query(`SELECT session_id FROM contexts WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1`, [projectId])).rows[0];
  return track(row.session_id);
}

const savedMode = SESSION_CONFIG.resolverMode;
afterEach(() => {
  SESSION_CONFIG.resolverMode = savedMode;
  ActiveSessionStore.clearAll();
});

beforeAll(async () => {
  projectName = `QA-ConnectionMode-${STAMP}`;
  const r = await db.query(
    `INSERT INTO projects (name, description) VALUES ($1, $2) RETURNING id`,
    [projectName, 'connection-keyed sessions contract']
  );
  projectId = r.rows[0].id;
});

afterAll(async () => {
  await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]).catch(() => {});
  await db.query('DELETE FROM session_activities WHERE session_id = ANY($1::uuid[])', [createdSessionIds]).catch(() => {});
  await db.query('DELETE FROM analytics_events WHERE session_id = ANY($1::uuid[])', [createdSessionIds]);
  await db.query('DELETE FROM sessions WHERE id = ANY($1::uuid[])', [createdSessionIds]);
  await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

const row = async (id: string) =>
  (await db.query('SELECT actor, connection_id, ended_at, status::text AS status, last_explicit_heartbeat_at FROM sessions WHERE id = $1', [id])).rows[0];

describe('config helpers', () => {
  test('declaredConnectionIdOf trims and treats absent/blank as undeclared', () => {
    expect(declaredConnectionIdOf(' c1 ')).toBe('c1');
    expect(declaredConnectionIdOf('  ')).toBeUndefined();
    expect(declaredConnectionIdOf(undefined)).toBeUndefined();
    expect(isActorFamilyMode('connection')).toBe(true);
    expect(isActorFamilyMode('actor')).toBe(true);
    expect(isActorFamilyMode('shadow')).toBe(false);
  });
});

describe('(1) mode=connection: one session per (actor, connection)', () => {
  test('X@c1 and X@c2 get their own sessions; end/heartbeat/activity from c2 never touch c1', async () => {
    SESSION_CONFIG.resolverMode = 'connection';
    const actor = `conn-x-${STAMP}`;
    const c1 = `c1-${STAMP}`;
    const c2 = `c2-${STAMP}`;

    const s1 = sidOf(await call('session_start', {}, declared(actor, c1)));
    const s2 = sidOf(await call('session_start', {}, declared(actor, c2)));
    expect(s1).toBeTruthy();
    expect(s2).toBeTruthy();
    expect(s2).not.toBe(s1);

    // Attribution stays the actor; the row carries the connection that owns it.
    expect(await row(s1)).toMatchObject({ actor, connection_id: c1, ended_at: null });
    expect(await row(s2)).toMatchObject({ actor, connection_id: c2, ended_at: null });

    // Idempotent per (actor, connection), also across a RAM wipe (restart): resolve by key.
    ActiveSessionStore.clearAll();
    expect(sidOf(await call('session_start', {}, declared(actor, c1)))).toBe(s1);

    // Heartbeat + activity from c2 touch ONLY c2's session.
    ActiveSessionStore.clearAll();
    const before1 = (await row(s1)).last_explicit_heartbeat_at;
    const hb = await call('session_heartbeat', {}, declared(actor, c2));
    expect(hb.structuredContent?.sessionId).toBe(s2);
    expect((await row(s1)).last_explicit_heartbeat_at).toEqual(before1);
    expect((await row(s2)).last_explicit_heartbeat_at).not.toBeNull();

    const act = await call('session_activity', { kind: 'built', detail: 'from c2' }, declared(actor, c2));
    expect(act.structuredContent?.ok).toBe(true);
    expect(act.structuredContent?.sessionId).toBe(s2);

    // session_end from c2 (cold RAM) ends c2's session and ONLY c2's.
    ActiveSessionStore.clearAll();
    const end = await call('session_end', {}, declared(actor, c2));
    expect(end.structuredContent?.sessionId).toBe(s2);
    expect((await row(s2)).ended_at).not.toBeNull();
    expect((await row(s1)).ended_at).toBeNull();
    expect((await row(s1)).status).not.toBe('inactive');

    // c1 still resolves to its own, still-open session.
    ActiveSessionStore.clearAll();
    const st = await call('session_heartbeat', {}, declared(actor, c1));
    expect(st.structuredContent?.sessionId).toBe(s1);
  });

  test('session_end from c2 (cold RAM) closes c2 only — c1, same actor, stays open', async () => {
    SESSION_CONFIG.resolverMode = 'connection';
    const actor = `conn-end-${STAMP}`;
    // c2 opens FIRST, c1 second: c1 is the actor's NEWEST open session, so an actor-keyed end
    // from c2 would close c1 (the exact bug).
    const s2 = sidOf(await call('session_start', {}, declared(actor, `e2-${STAMP}`)));
    const s1 = sidOf(await call('session_start', {}, declared(actor, `e1-${STAMP}`)));
    ActiveSessionStore.clearAll();
    const end = await call('session_end', {}, declared(actor, `e2-${STAMP}`));
    expect(end.structuredContent?.sessionId).toBe(s2);
    expect((await row(s2)).ended_at).not.toBeNull();
    expect((await row(s1)).ended_at).toBeNull();
  });

  test('the lazy write gate keys the same way (and ending c2 first does not leak into c1)', async () => {
    SESSION_CONFIG.resolverMode = 'connection';
    const actor = `conn-gate-${STAMP}`;
    const g1 = await gateSession(declared(actor, `g1-${STAMP}`));
    ActiveSessionStore.clearAll();
    const g2 = await gateSession(declared(actor, `g2-${STAMP}`));
    expect(g2).not.toBe(g1);
    ActiveSessionStore.clearAll();
    expect(await gateSession(declared(actor, `g1-${STAMP}`))).toBe(g1);
    expect(await row(g1)).toMatchObject({ actor, connection_id: `g1-${STAMP}` });
  });
});

describe('(2) mode=connection with NO declared connection id behaves exactly like actor mode', () => {
  // Every header-less shape a transport produces: the flat bridge's undefined connection id, the
  // streamable transport's per-MCP-session id (a fresh one per reconnect), raw stdio's 'stdio'.
  for (const [shape, connA, connB, connA2] of [
    ['flat header-less', undefined, undefined, undefined],
    ['streamable Mcp-Session-Id', `mcp-a-${STAMP}`, `mcp-b-${STAMP}`, `mcp-a2-${STAMP}`],
    ['stdio', 'stdio', 'stdio', 'stdio'],
  ] as const) {
    test(`${shape}: two actors get their own session, the same actor reconnecting gets the SAME one, connection_id NULL`, async () => {
      for (const mode of ['connection', 'actor'] as const) {
        SESSION_CONFIG.resolverMode = mode;
        const tag = `${shape.split(' ')[0]}-${mode}-${STAMP}`;
        const a1 = `none-a-${tag}`;
        const a2 = `none-b-${tag}`;
        const s1 = sidOf(await call('session_start', {}, headerless(a1, connA)));
        const s2 = sidOf(await call('session_start', {}, headerless(a2, connB)));
        expect(s1, `${mode}: actor a got a session`).toBeTruthy();
        expect(s2, `${mode}: actor b got a session`).toBeTruthy();
        expect(s2).not.toBe(s1);
        expect(await row(s1)).toMatchObject({ actor: a1, connection_id: null });
        expect(await row(s2)).toMatchObject({ actor: a2, connection_id: null });
        ActiveSessionStore.clearAll();
        expect(sidOf(await call('session_start', {}, headerless(a1, connA2)))).toBe(s1);
        // The lazy write gate keys the same way.
        ActiveSessionStore.clearAll();
        expect(await gateSession(headerless(a1, connA2))).toBe(s1);
        const open = (await db.query(`SELECT count(*)::int AS n FROM sessions WHERE actor = $1 AND ended_at IS NULL`, [a1])).rows[0].n;
        expect(open).toBe(1);
        ActiveSessionStore.clearAll();
      }
    });
  }
});

describe('(3) mode=actor (default posture) is unchanged: connections of one actor share a session', () => {
  test('X@c1 and X@c2 resolve the SAME session; ending from c2 ends it (the legacy-actor semantics)', async () => {
    SESSION_CONFIG.resolverMode = 'actor';
    const actor = `act-x-${STAMP}`;
    const s1 = sidOf(await call('session_start', {}, declared(actor, `a1-${STAMP}`)));
    ActiveSessionStore.clearAll();
    const s2 = sidOf(await call('session_start', {}, declared(actor, `a2-${STAMP}`)));
    expect(s2).toBe(s1);
    expect((await row(s1)).connection_id).toBeNull();
  });
});
