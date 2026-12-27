/**
 * Presence beats are NOT explicit heartbeats.
 *
 * Drives the REAL streamable /mcp endpoint (HealthServer + RemoteMcpTransport + routeExecutor)
 * against a REAL migrated Postgres. The liveness verdict is the ONE shared rule
 * (`deriveSessionLiveness` from @mandrel/contracts, the function the Command sessions list API also
 * calls) applied, with mcp-server's SESSION_CONFIG thresholds, to the row the
 * server actually wrote. "Silence" is a controlled clock: timestamps are aged in SQL by the
 * thresholds' own config values.
 *
 * PROVES (done-when 1, 2, 3):
 *   1. a session whose only beats come from /mcp requests (no heartbeat call), silent past
 *      lostAfterSec AND liveActivityWithinSec, reads DORMANT — never LOST;
 *   2. a session that sent explicit `session heartbeat` calls (also with request-derived beats)
 *      and then stopped reads LOST;
 *   3. the dormant presence-only session returns to LIVE on the actor's next request on that
 *      connection, with the SAME session id (no new session minted).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

// vitest.setup.ts mocks 'crypto' with only randomUUID; the transport + bearer auth need the real one.
vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

const TOKEN = 'presence-liveness-test-token';
const STAMP = Date.now();
const ACTOR = `liveness-test-${STAMP}`;

type Db = typeof import('../config/database.js')['db'];
let db: Db;
let health: import('../server/healthServer.js').HealthServer;
let baseUrl: string;
let projectId: string;
let projectName: string;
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
  presence = await import('../services/session/connectionPresence.js');
  ({ ActiveSessionStore } = await import('../services/session/state/ActiveSessionStore.js'));
  const { routeExecutor } = await import('../routes/index.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');

  projectName = `QA-PresenceLiveness-${STAMP}`;
  projectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'connect presence test') RETURNING id`, [projectName])).rows[0].id;

  const executor = (tool: string, args: any, ctx?: any) => routeExecutor(tool, args, ctx);
  const deps = { executeMcpTool: executor as any, getServerStatus: async () => ({ version: 'test' }) };
  const remote = new RemoteMcpTransport(deps as any);
  health = new HealthServer(executor as any, remote);
  const bound = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? bound}`;
});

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


import { deriveSessionLiveness as contractsDerive } from '@mandrel/contracts';
import { SESSION_CONFIG as C } from '../config/sessionConfig.js';

const deriveSessionLiveness = (row: Parameters<typeof contractsDerive>[0]) => contractsDerive(row, new Date(), C);

const silentSec = Math.max(C.lostAfterSec, C.liveActivityWithinSec) + 60;

const liveness = async (actor: string) => {
  const [row] = await sessionsFor(actor);
  return { row, ...deriveSessionLiveness(row) };
};
/** Age every timestamp on the row by `sec` (the controlled clock), keeping their relative order. */
const goSilent = async (actor: string, sec: number) => {
  await db.query(
    `UPDATE sessions SET started_at = now() - ($2 || ' seconds')::interval,
            last_activity_at = now() - ($2 || ' seconds')::interval,
            last_heartbeat_at = now() - ($2 || ' seconds')::interval,
            last_explicit_heartbeat_at = CASE WHEN last_explicit_heartbeat_at IS NULL THEN NULL
                                              ELSE now() - ($2 || ' seconds')::interval END
      WHERE actor = $1`,
    [actor, String(sec)]
  );
  presence.resetConnectionPresenceForTests(); // the in-RAM throttle must not outlive the "wait"
};

describe('presence beats vs explicit heartbeats — liveness', () => {
  it('(1) presence-only session: requests on /mcp, then silence past lostAfter + liveActivityWithin -> DORMANT, never LOST', async () => {
    const actor = `${ACTOR}-idle`;
    const conn = `conn-${actor}`;
    const sid = await connect(actor, conn);
    await callTool(sid, actor, 'mandrel_ping', {}, conn);
    const fresh = await liveness(actor);
    expect(fresh.row.last_heartbeat_at).not.toBeNull(); // presence DID beat
    expect(fresh.row.last_explicit_heartbeat_at).toBeNull(); // ...but it is not an explicit heartbeat
    expect(fresh.liveness).toBe('live');

    await goSilent(actor, silentSec);
    const idle = await liveness(actor);
    expect(idle.heartbeat_age_sec).toBeGreaterThan(C.lostAfterSec);
    expect(idle.activity_age_sec).toBeGreaterThan(C.liveActivityWithinSec);
    expect(idle.liveness).toBe('dormant');
  });

  it('(2) explicit heartbeats then silence -> LOST, including when it also had request-derived beats', async () => {
    const actor = `${ACTOR}-daemon`;
    const conn = `conn-${actor}`;
    const sid = await connect(actor, conn); // presence beat
    const hb = await callTool(sid, actor, 'session_heartbeat', {}, conn);
    expect(hb.text).toContain('heartbeat recorded');
    await callTool(sid, actor, 'mandrel_ping', {}, conn); // more request-derived traffic
    const alive = await liveness(actor);
    expect(alive.row.last_explicit_heartbeat_at).not.toBeNull();
    expect(alive.liveness).toBe('live');

    await goSilent(actor, silentSec);
    expect((await liveness(actor)).liveness).toBe('lost');

    // A LATER presence beat does not rescue a stalled explicit timer (a LOST daemon never hides).
    await db.query(`UPDATE sessions SET last_heartbeat_at = now() WHERE actor = $1`, [actor]);
    expect((await liveness(actor)).liveness).toBe('lost');
  });

  it('(3) the dormant presence-only session re-attaches on the next request, SAME session id (quiet: a read is presence, not work)', async () => {
    const actor = `${ACTOR}-resume`;
    const conn = `conn-${actor}`;
    const sid = await connect(actor, conn);
    const [before] = await sessionsFor(actor);
    await goSilent(actor, silentSec);
    expect((await liveness(actor)).liveness).toBe('dormant');

    const r = await callTool(sid, actor, 'mandrel_ping', {}, conn);
    expect(r.status).toBe(200);
    const rows = await sessionsFor(actor);
    expect(rows).toHaveLength(1); // no new session minted
    expect(rows[0].id).toBe(before.id);
    expect(rows[0].ended_at).toBeNull();
    expect(rows[0].last_explicit_heartbeat_at).toBeNull(); // still presence-only
    // a READ re-attaches (status back to active, same session id) but no longer
    // bumps last_activity_at — presence is proven by the fresh presence beat, not by content
    // work, so the session is QUIET (present, not working), not Live.
    expect(deriveSessionLiveness(rows[0]).liveness).toBe('quiet');
    expect(rows[0].status).toBe('active');
  });
});
