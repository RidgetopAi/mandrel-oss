/**
 * Session project correctness — v0.79.5 regression.
 *
 * Drives the REAL streamable /mcp endpoint (HealthServer + RemoteMcpTransport + routeExecutor)
 * against a REAL Postgres with project P (named aidis-bootstrap, reached by the bootstrap rung, carrying no flag), project M, and a separate project F carrying the retired metadata.is_primary flag that must never be chosen.
 *
 *   1. initialize carrying X-Actor-ID + X-Mandrel-Project=M opens a session IN M (not P).
 *   2. an actor with an OPEN session in P calling session_start {project: M} gets a session in
 *      M, the P session is ended, and a session_activity to a session in M is accepted. Run in
 *      the actor resolver mode (where the reuse lived).
 *   3. an unbound initialize resolves to P through the bootstrap rung, never to the flagged project F.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

const TOKEN = 'session-project-correctness-token';
const STAMP = Date.now();

type Db = typeof import('../config/database.js')['db'];
let db: Db;
let health: import('../server/healthServer.js').HealthServer;
let baseUrl: string;
let pId: string;
let mId: string;
let fId: string;
let SESSION_CONFIG: typeof import('../config/sessionConfig.js')['SESSION_CONFIG'];
let ActiveSessionStore: typeof import('../services/session/state/ActiveSessionStore.js')['ActiveSessionStore'];
let presence: typeof import('../services/session/connectionPresence.js');
const P_NAME = 'aidis-bootstrap';
const F_NAME = `QA-Flagged-${STAMP}`;
const M_NAME = `QA-Matop-${STAMP}`;

async function rpc(body: unknown, headers: Record<string, string>) {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function connect(actor: string, connId: string, project?: string): Promise<{ sid: string; headers: Record<string, string> }> {
  const headers: Record<string, string> = { 'X-Actor-ID': actor, 'X-Connection-ID': connId };
  if (project) headers['X-Mandrel-Project'] = project;
  const res = await rpc(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'spc-test', version: '1' } } },
    headers
  );
  expect(res.status).toBe(200);
  const sid = res.headers.get('mcp-session-id')!;
  expect(sid).toBeTruthy();
  await res.text();
  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { ...headers, 'Mcp-Session-Id': sid }).then((r) => r.text());
  return { sid, headers };
}

async function callTool(c: { sid: string; headers: Record<string, string> }, name: string, args: Record<string, unknown>) {
  const res = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, { ...c.headers, 'Mcp-Session-Id': c.sid });
  const text = await res.text();
  const data = text.split('\n').find((l) => l.startsWith('data:'));
  const json = JSON.parse(data ? data.slice(5) : text);
  return json.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };
}

const sessionsFor = async (actor: string) =>
  (await db.query(`SELECT id, project_id, ended_at FROM sessions WHERE actor = $1 ORDER BY started_at`, [actor])).rows;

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
  ({ ActiveSessionStore } = await import('../services/session/state/ActiveSessionStore.js'));
  presence = await import('../services/session/connectionPresence.js');
  const { routeExecutor } = await import('../routes/index.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');

  // P is the newest aidis-bootstrap project (the bootstrap rung) and carries no flag; F carries
  // the retired is_primary flag and is created AFTER P so a flag-preferring rung would pick it.
  pId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'bootstrap') RETURNING id`, [P_NAME])).rows[0].id;
  fId = (await db.query(`INSERT INTO projects (name, description, metadata) VALUES ($1, 'flagged', '{"is_primary": true}') RETURNING id`, [F_NAME])).rows[0].id;
  mId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'matop') RETURNING id`, [M_NAME])).rows[0].id;

  const executor = (tool: string, args: any, ctx?: any) => routeExecutor(tool, args, ctx);
  const deps = { executeMcpTool: executor as any, getServerStatus: async () => ({ version: 'test' }) };
  health = new HealthServer(executor as any, new RemoteMcpTransport(deps as any));
  const bound = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? bound}`;
});

afterAll(async () => {
  try {
    if (health) await health.stop();
  } finally {
    if (db) {
      for (const id of [pId, mId, fId].filter(Boolean)) {
        await db.query(`DELETE FROM contexts WHERE project_id = $1`, [id]).catch(() => {});
        await db.query(`DELETE FROM session_activities WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)`, [id]).catch(() => {});
        await db.query(`DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)`, [id]).catch(() => {});
        await db.query(`DELETE FROM sessions WHERE project_id = $1`, [id]).catch(() => {});
        await db.query(`DELETE FROM projects WHERE id = $1`, [id]).catch(() => {});
      }
    }
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  presence.resetConnectionPresenceForTests();
  ActiveSessionStore.clearAll();
});

describe('session project correctness', () => {
  it('(1) connect with X-Mandrel-Project=M opens the session in M, not the bootstrap project', async () => {
    const actor = `orb-a-${STAMP}`;
    await connect(actor, `conn-${actor}`, M_NAME);
    const rows = await sessionsFor(actor);
    expect(rows).toHaveLength(1);
    expect(rows[0].project_id).toBe(mId);
  });

  it('(3) an unbound connect resolves to P through the bootstrap rung, never the flagged project', async () => {
    const actor = `orb-unbound-${STAMP}`;
    await connect(actor, `conn-${actor}`);
    const rows = await sessionsFor(actor);
    expect(rows).toHaveLength(1);
    expect(rows[0].project_id).toBe(pId);
    expect(rows[0].project_id).not.toBe(fId);
  });

  it.each(['actor'] as const)(
    '(2) [%s] session_start {project: M} never returns the actor\'s open P session; activity into M is accepted',
    async (mode) => {
      const original = SESSION_CONFIG.resolverMode;
      (SESSION_CONFIG as any).resolverMode = mode;
      try {
        const tag = `${mode}-${STAMP}`;
        // A coordinator-ish orb already working in M.
        const orbA = await connect(`orb-a2-${tag}`, `conn-a2-${tag}`, M_NAME);
        const aSession = (await sessionsFor(`orb-a2-${tag}`))[0];
        expect(aSession.project_id).toBe(mId);

        // orb-b connects UNBOUND: its open session lands in P (the bootstrap rung).
        const actorB = `orb-b-${tag}`;
        const orbB = await connect(actorB, `conn-b-${tag}`);
        const before = await sessionsFor(actorB);
        expect(before).toHaveLength(1);
        expect(before[0].project_id).toBe(pId);
        expect(before[0].ended_at).toBeNull();

        const started = await callTool(orbB, 'session_start', { project: M_NAME });
        expect(started.isError).toBeFalsy();
        const startedId: string = started.structuredContent.sessionId;
        expect(startedId).not.toBe(before[0].id);
        const startedRow = (await db.query(`SELECT project_id, ended_at FROM sessions WHERE id = $1`, [startedId])).rows[0];
        expect(startedRow.project_id).toBe(mId);
        expect(startedRow.ended_at).toBeNull();

        // The P session is no longer the actor's open session.
        const pRow = (await db.query(`SELECT ended_at FROM sessions WHERE id = $1`, [before[0].id])).rows[0];
        expect(pRow.ended_at).not.toBeNull();
        const open = (await sessionsFor(actorB)).filter((r) => !r.ended_at);
        expect(open.map((r) => r.project_id)).toEqual([mId]);

        // The caller names its project the way a client does (the connection is unbound, so the
        // activity has no other rung), then same-project activity is accepted (no cross-project refusal).
        const switched = await callTool(orbB, 'project_switch', { project: M_NAME });
        expect(switched.isError, JSON.stringify(switched.content)).toBeFalsy();
        const act = await callTool(orbB, 'session_activity', { kind: 'note', detail: 'hello from orb-b', toSessionId: aSession.id });
        expect(act.isError, JSON.stringify(act.content)).toBeFalsy();
        void orbA;
      } finally {
        (SESSION_CONFIG as any).resolverMode = original;
      }
    }
  );
});
