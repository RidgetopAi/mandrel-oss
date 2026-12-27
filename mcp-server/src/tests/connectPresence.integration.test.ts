/**
 * Sessions live — a client that CONNECTS shows up.
 *
 * Drives the REAL streamable /mcp endpoint (HealthServer + RemoteMcpTransport + the REAL
 * routeExecutor) against a REAL Postgres, with raw JSON-RPC over fetch so the headers the
 * product reads (X-Actor-ID, Mcp-Session-Id) are exactly what a client sends.
 *
 * PROVES (done-when 1–3):
 *   1. initialize with X-Actor-ID opens ONE session; a following read refreshes
 *      last_heartbeat_at; a following content write attaches to that SAME session; a flat
 *      /mcp/tools/mandrel_ping with the same actor opens NO session.
 *   2. heartbeat writes are throttled (20 requests inside the window → <=1 UPDATE).
 *   3. transport DELETE ends a connection-opened session (no writes); idle past the threshold
 *      ends it too; a session another connection still holds is NOT ended.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

// vitest.setup.ts mocks 'crypto' with only randomUUID; the transport + bearer auth need the real one.
vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

const TOKEN = 'connect-presence-test-token';
const STAMP = Date.now();
const ACTOR = `amp-test-${STAMP}`;

type Db = typeof import('../config/database.js')['db'];
let db: Db;
let health: import('../server/healthServer.js').HealthServer;
let baseUrl: string;
let projectId: string;
let projectName: string;
let SESSION_CONFIG: typeof import('../config/sessionConfig.js')['SESSION_CONFIG'];
let presence: typeof import('../services/session/connectionPresence.js');
let ActiveSessionStore: typeof import('../services/session/state/ActiveSessionStore.js')['ActiveSessionStore'];

const MCP_HEADERS = (extra: Record<string, string> = {}) => ({
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  Authorization: `Bearer ${TOKEN}`,
  'X-Mandrel-Project': projectName,
  ...extra,
});

async function rpc(body: unknown, headers: Record<string, string>) {
  const res = await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: MCP_HEADERS(headers), body: JSON.stringify(body) });
  return res;
}

async function connect(actor: string | null, connId?: string): Promise<string> {
  const headers: Record<string, string> = {};
  if (actor) headers['X-Actor-ID'] = actor;
  if (connId) headers['X-Connection-ID'] = connId;
  const res = await rpc(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'presence-test', version: '1' } } },
    headers
  );
  expect(res.status).toBe(200);
  const sid = res.headers.get('mcp-session-id');
  expect(sid).toBeTruthy();
  await res.text();
  // notifications/initialized
  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { ...headers, 'Mcp-Session-Id': sid! }).then((r) => r.text());
  return sid!;
}

async function callTool(sid: string, actor: string | null, name: string, args: Record<string, unknown>, connId?: string) {
  const headers: Record<string, string> = { 'Mcp-Session-Id': sid };
  if (actor) headers['X-Actor-ID'] = actor;
  if (connId) headers['X-Connection-ID'] = connId;
  const res = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, headers);
  const text = await res.text();
  return { status: res.status, text };
}

// The transport ends a session fire-and-forget (the DELETE answers before ended_at is set), so a
// test waits for the row itself — a bounded poll, never a fixed sleep. Each test that polls sets
// its own timeout above the deadline so the poll's assertion fails first with a named message.
const SESSION_END_DEADLINE_MS = 20_000;
// beforeAll imports the whole server graph and boots a listener; under heavy CPU load that exceeds vitest's 10 s default hook timeout.
const SETUP_HOOK_TIMEOUT_MS = 120_000;
const SESSION_END_POLL_INTERVAL_MS = 50;
const SESSION_END_TEST_TIMEOUT_MS = SESSION_END_DEADLINE_MS + 10_000;

async function waitForSessionEnded(actor: string): Promise<void> {
  await vi.waitFor(
    async () => {
      const [row] = await sessionsFor(actor);
      expect(row?.ended_at, `sessions.ended_at for actor ${actor} still NULL after ${SESSION_END_DEADLINE_MS} ms`).not.toBeNull();
      expect(row?.ended_at).toBeDefined();
    },
    { timeout: SESSION_END_DEADLINE_MS, interval: SESSION_END_POLL_INTERVAL_MS },
  );
}

const sessionsFor = async (actor: string) =>
  (await db.query(`SELECT * FROM sessions WHERE actor = $1 ORDER BY started_at`, [actor])).rows;

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  vi.stubEnv('MCP_AUTH_TOKEN', TOKEN);
  vi.stubEnv('MCP_ALLOWED_HOSTS', `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`);
  vi.stubEnv('MANDREL_AIDIS_MCP_PORT', String(port));
  vi.stubEnv('MCP_BRIDGE_AUTH_ENABLED', 'false');
  vi.stubEnv('AIDIS_SKIP_BACKGROUND', 'true');
  vi.stubEnv('AIDIS_SKIP_STDIO', 'true');

  ({ db } = await import('../config/database.js'));
  ({ SESSION_CONFIG } = await import('../config/sessionConfig.js'));
  presence = await import('../services/session/connectionPresence.js');
  ({ ActiveSessionStore } = await import('../services/session/state/ActiveSessionStore.js'));
  const { routeExecutor } = await import('../routes/index.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');

  projectName = `QA-Presence-${STAMP}`;
  projectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'connect presence test') RETURNING id`, [projectName])).rows[0].id;

  const executor = (tool: string, args: any, ctx?: any) => routeExecutor(tool, args, ctx);
  const deps = { executeMcpTool: executor as any, getServerStatus: async () => ({ version: 'test' }) };
  const remote = new RemoteMcpTransport(deps as any);
  health = new HealthServer(executor as any, remote);
  const bound = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? bound}`;
}, SETUP_HOOK_TIMEOUT_MS);

afterAll(async () => {
  try {
    if (health) await health.stop();
  } finally {
    if (db && projectId) {
      await db.query(`DELETE FROM contexts WHERE project_id = $1`, [projectId]).catch(() => {});
      await db.query(`DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)`, [projectId]).catch(() => {});
      await db.query(`DELETE FROM sessions WHERE project_id = $1`, [projectId]).catch(() => {});
      await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]).catch(() => {});
    }
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  presence.resetConnectionPresenceForTests();
  ActiveSessionStore.clearAll();
});

describe('connect presence — initialize / heartbeat / same-session / flat probe', () => {
  it('initialize+X-Actor-ID opens ONE session; read heartbeats; write attaches to the SAME session; flat ping opens none', async () => {
    const actor = `${ACTOR}-a`;
    const sid = await connect(actor, `conn-${actor}`);

    let rows = await sessionsFor(actor);
    expect(rows).toHaveLength(1);
    const opened = rows[0];
    expect(opened.creation_reason).toBe('connect');
    expect(opened.ended_at).toBeNull();
    expect(opened.last_heartbeat_at).not.toBeNull(); // connect stamps the first heartbeat

    // Age the heartbeat + clear the throttle so the following READ must refresh it.
    await db.query(`UPDATE sessions SET last_heartbeat_at = now() - interval '1 hour' WHERE id = $1`, [opened.id]);
    presence.resetConnectionPresenceForTests();
    const read = await callTool(sid, actor, 'mandrel_ping', {}, `conn-${actor}`);
    expect(read.status).toBe(200);
    rows = await sessionsFor(actor);
    expect(rows).toHaveLength(1);
    expect(Date.now() - new Date(rows[0].last_heartbeat_at).getTime()).toBeLessThan(60_000);

    // A content WRITE lands in the SAME session — no second row.
    const write = await callTool(sid, actor, 'context_store', { content: `presence write ${STAMP}`, type: 'note' }, `conn-${actor}`);
    expect(write.status).toBe(200);
    rows = await sessionsFor(actor);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(opened.id);
    const ctxRow = (await db.query(`SELECT session_id FROM contexts WHERE content = $1`, [`presence write ${STAMP}`])).rows[0];
    expect(ctxRow?.session_id).toBe(opened.id);

    // Flat /mcp/tools/* with the SAME actor opens NO session (probe noise stays out).
    const flatActor = `${ACTOR}-flat`;
    const flat = await fetch(`${baseUrl}/mcp/tools/mandrel_ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'X-Actor-ID': flatActor, 'X-Connection-ID': `conn-${flatActor}` },
      body: '{}',
    });
    expect(flat.status).toBe(200);
    await flat.text();
    expect(await sessionsFor(flatActor)).toHaveLength(0);
  });

  it('a connection that declares NO actor opens no session', async () => {
    const before = (await db.query(`SELECT COUNT(*)::int n FROM sessions WHERE project_id = $1`, [projectId])).rows[0].n;
    const sid = await connect(null, `conn-noactor-${STAMP}`);
    await callTool(sid, null, 'mandrel_ping', {}, `conn-noactor-${STAMP}`);
    const after = (await db.query(`SELECT COUNT(*)::int n FROM sessions WHERE project_id = $1`, [projectId])).rows[0].n;
    expect(after).toBe(before);
  });
});

describe('connect presence — heartbeat throttle', () => {
  it('20 requests inside heartbeatMinIntervalSec produce <=1 heartbeat write', async () => {
    const actor = `${ACTOR}-throttle`;
    const sid = await connect(actor, `conn-${actor}`);
    const [row] = await sessionsFor(actor);
    // Window starts clean: drop the connect-time beat so the count is only the 20 requests.
    presence.resetConnectionPresenceForTests();
    await db.query(`UPDATE sessions SET last_heartbeat_at = NULL WHERE id = $1`, [row.id]);

    const { SessionRepo } = await import('../services/session/infra/db/SessionRepo.js');
    const spy = vi.spyOn(SessionRepo, 'recordHeartbeat');
    try {
      for (let i = 0; i < 20; i++) await callTool(sid, actor, 'mandrel_ping', {}, `conn-${actor}`);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
      expect(presence.getConnectionPresenceStats().issued).toBeLessThanOrEqual(1);
      expect(presence.getConnectionPresenceStats().suppressedByThrottle).toBeGreaterThanOrEqual(19);
    } finally {
      spy.mockRestore();
    }
    const [after] = await sessionsFor(actor);
    expect(after.last_heartbeat_at).not.toBeNull();
  });
});

describe('connect presence — disconnect / idle / shared', () => {
  it('transport DELETE ends a connection-opened session that has no writes', async () => {
    const actor = `${ACTOR}-del`;
    const sid = await connect(actor, `conn-${actor}`);
    const [row] = await sessionsFor(actor);
    expect(row.ended_at).toBeNull();
    const res = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: MCP_HEADERS({ 'Mcp-Session-Id': sid, 'X-Actor-ID': actor }) });
    expect([200, 204]).toContain(res.status);
    await res.text();
    await waitForSessionEnded(actor);
    const [after] = await sessionsFor(actor);
    expect(after.activity_count ?? 0).toBe(0); // no writes were made
  }, SESSION_END_TEST_TIMEOUT_MS);

  it('idle past connectedIdleEndSec ends a connected-only session; one with a write is left alone', async () => {
    const idleActor = `${ACTOR}-idle`;
    const writerActor = `${ACTOR}-idlew`;
    await connect(idleActor, `conn-${idleActor}`);
    const wsid = await connect(writerActor, `conn-${writerActor}`);
    await callTool(wsid, writerActor, 'context_store', { content: `idle writer ${STAMP}`, type: 'note' }, `conn-${writerActor}`);
    await db.query(
      `UPDATE sessions SET started_at = now() - interval '2 hours', last_activity_at = now() - interval '2 hours',
              last_heartbeat_at = now() - interval '2 hours' WHERE actor = ANY($1::text[])`,
      [[idleActor, writerActor]]
    );
    const ended = await presence.sweepConnectedIdle();
    const [idleRow] = await sessionsFor(idleActor);
    const [writerRow] = await sessionsFor(writerActor);
    expect(idleRow.ended_at).not.toBeNull();
    expect(ended).toContain(idleRow.id);
    expect(writerRow.ended_at).toBeNull();
    // and a FRESH connected-only session is not swept
    const freshActor = `${ACTOR}-fresh`;
    await connect(freshActor, `conn-${freshActor}`);
    await presence.sweepConnectedIdle();
    expect((await sessionsFor(freshActor))[0].ended_at).toBeNull();
    expect(SESSION_CONFIG.connectedIdleEndSec).toBeGreaterThan(0);
  });

  it('a session another connection still holds is NOT ended when one connection disconnects', async () => {
    const actor = `${ACTOR}-shared`;
    // Same X-Connection-ID on two transports → both resolve the SAME connection-keyed session.
    const conn = `conn-${actor}`;
    const sidA = await connect(actor, conn);
    const sidB = await connect(actor, conn);
    const rows = await sessionsFor(actor);
    expect(rows).toHaveLength(1);

    const delA = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: MCP_HEADERS({ 'Mcp-Session-Id': sidA, 'X-Actor-ID': actor, 'X-Connection-ID': conn }) });
    await delA.text();
    await new Promise((r) => setTimeout(r, 300));
    expect((await sessionsFor(actor))[0].ended_at).toBeNull(); // B still holds it

    const delB = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: MCP_HEADERS({ 'Mcp-Session-Id': sidB, 'X-Actor-ID': actor, 'X-Connection-ID': conn }) });
    await delB.text();
    await waitForSessionEnded(actor); // last holder gone → ended
  }, SESSION_END_TEST_TIMEOUT_MS);
});
