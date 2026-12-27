/**
 * Connection-keyed sessions THROUGH THE REAL TRANSPORTS (clause 2).
 *
 * The critic's round-1 finding: in resolver mode 'connection' a client that sends NO
 * X-Connection-ID was keyed on whatever connection id the TRANSPORT filled in — the flat
 * bridge's shared 'http-default' (two actors collided on one key → unique-index violation) and
 * the streamable transport's per-MCP-session Mcp-Session-Id (every reconnect minted a new
 * session). A handler-level test cannot see either: both substitutions happen in the transport.
 *
 * So this boots the SHIPPED composition — `new MandrelMcpServer()` builds its own HealthServer,
 * RemoteMcpTransport and executor (healthServer → MandrelMcpServer.executeMcpTool → gateway →
 * routeExecutor) — on a real port against real Postgres, and speaks raw HTTP with exactly the
 * headers a client sends. Header-less callers must behave exactly as in mode 'actor'; a
 * declared X-Connection-ID keeps its own session (round-1 clause 1).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

// vitest.setup.ts mocks 'crypto' with a counter randomUUID; the transport needs real ids.
vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

const TOKEN = 'connection-mode-transport-test-token';
const STAMP = Date.now();

type Db = typeof import('../config/database.js')['db'];
let db: Db;
let health: { start(): Promise<number>; stop(): Promise<void>; address(): AddressInfo | string | null };
let baseUrl: string;
let projectId: string;
let projectName: string;
let SESSION_CONFIG: typeof import('../config/sessionConfig.js')['SESSION_CONFIG'];
let ActiveSessionStore: typeof import('../services/session/state/ActiveSessionStore.js')['ActiveSessionStore'];
let savedMode: string;

const headersFor = (actor: string, connId?: string, extra: Record<string, string> = {}) => ({
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  Authorization: `Bearer ${TOKEN}`,
  'X-Mandrel-Project': projectName,
  'X-Actor-ID': actor,
  ...(connId ? { 'X-Connection-ID': connId } : {}),
  ...extra,
});

/** Parse a streamable response (SSE or JSON) into its JSON-RPC message. */
async function jsonRpcOf(res: Response): Promise<any> {
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = text.split('\n').filter((l) => l.startsWith('data:'));
    return data.length ? JSON.parse(data[data.length - 1].slice(5)) : null;
  }
  return text ? JSON.parse(text) : null;
}

/** A streamable MCP client: initialize → initialized → tools/call, on one Mcp-Session-Id. */
async function streamable(actor: string, connId?: string) {
  const init = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: headersFor(actor, connId),
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'conn-mode-test', version: '1' } },
    }),
  });
  expect(init.status).toBe(200);
  const sid = init.headers.get('mcp-session-id');
  expect(sid).toBeTruthy();
  await init.text();
  const sh = headersFor(actor, connId, { 'Mcp-Session-Id': sid! });
  await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: sh, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }).then((r) => r.text());
  let id = 10;
  return {
    mcpSessionId: sid!,
    async session(action: 'start' | 'end'): Promise<string | null> {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: sh,
        body: JSON.stringify({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name: 'session', arguments: { action } } }),
      });
      const msg = await jsonRpcOf(res);
      expect(msg?.result?.isError ?? false, JSON.stringify(msg).slice(0, 400)).toBe(false);
      return msg?.result?.structuredContent?.sessionId ?? null;
    },
  };
}

/** A flat /mcp/tools/* call. */
async function flat(tool: string, actor: string, connId?: string): Promise<string | null> {
  const res = await fetch(`${baseUrl}/mcp/tools/${tool}`, { method: 'POST', headers: headersFor(actor, connId), body: JSON.stringify({ arguments: {} }) });
  const body: any = await res.json();
  expect(body?.result?.isError ?? false, JSON.stringify(body).slice(0, 400)).toBe(false);
  return body?.result?.structuredContent?.sessionId ?? null;
}

const rowOf = async (id: string | null) =>
  (await db.query(`SELECT actor, connection_id, ended_at FROM sessions WHERE id = $1`, [id])).rows[0];
const openFor = async (actor: string) =>
  (await db.query(`SELECT count(*)::int AS n FROM sessions WHERE actor = $1 AND ended_at IS NULL`, [actor])).rows[0].n;

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  vi.stubEnv('MCP_AUTH_TOKEN', TOKEN);
  vi.stubEnv('MCP_ALLOWED_HOSTS', `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`);
  vi.stubEnv('MANDREL_AIDIS_MCP_PORT', String(port));
  vi.stubEnv('MCP_BRIDGE_AUTH_ENABLED', 'false');
  vi.stubEnv('AIDIS_SKIP_BACKGROUND', 'true');
  vi.stubEnv('AIDIS_SKIP_STDIO', 'true');
  vi.stubEnv('AIDIS_DISABLE_PROCESS_EXIT_HANDLERS', 'true');
  vi.stubEnv('AIDIS_LOCK_FILE', path.join(os.tmpdir(), `aidis-connmode-${STAMP}.lock`));

  ({ db } = await import('../config/database.js'));
  ({ SESSION_CONFIG } = await import('../config/sessionConfig.js'));
  ({ ActiveSessionStore } = await import('../services/session/state/ActiveSessionStore.js'));
  savedMode = SESSION_CONFIG.resolverMode;

  projectName = `QA-ConnModeTransport-${STAMP}`;
  projectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'connection mode transport test') RETURNING id`, [projectName])).rows[0].id;

  // THE SHIPPED COMPOSITION: the server builds its own HealthServer + RemoteMcpTransport + executor.
  const { default: MandrelMcpServer } = await import('../server/MandrelMcpServer.js');
  const server = new MandrelMcpServer();
  health = (server as any).healthServer;
  const bound = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? bound}`;
});

afterAll(async () => {
  try {
    if (health) await health.stop();
  } finally {
    if (SESSION_CONFIG) SESSION_CONFIG.resolverMode = savedMode as any;
    if (db && projectId) {
      await db.query(`DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)`, [projectId]).catch(() => {});
      await db.query(`DELETE FROM sessions WHERE project_id = $1`, [projectId]).catch(() => {});
      await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]).catch(() => {});
    }
    vi.unstubAllEnvs();
  }
});

afterEach(() => {
  SESSION_CONFIG.resolverMode = savedMode as any;
  ActiveSessionStore.clearAll();
});

describe('no X-Connection-ID: mode connection behaves exactly like mode actor', () => {
  for (const mode of ['connection', 'actor'] as const) {
    it(`[${mode}] streamable /mcp: two actors get their own session; the same actor on a NEW MCP session gets the SAME one`, async () => {
      SESSION_CONFIG.resolverMode = mode;
      const a = `s-a-${mode}-${STAMP}`;
      const b = `s-b-${mode}-${STAMP}`;
      const ca1 = await streamable(a);
      const sa = await ca1.session('start');
      const sb = await (await streamable(b)).session('start');
      expect(sa).toBeTruthy();
      expect(sb).toBeTruthy();
      expect(sb).not.toBe(sa);
      expect(await rowOf(sa)).toMatchObject({ actor: a, connection_id: null, ended_at: null });
      expect(await rowOf(sb)).toMatchObject({ actor: b, connection_id: null, ended_at: null });

      // Reconnect: a brand-new Mcp-Session-Id, same actor, still no X-Connection-ID.
      const ca2 = await streamable(a);
      expect(ca2.mcpSessionId).not.toBe(ca1.mcpSessionId);
      expect(await ca2.session('start')).toBe(sa);
      expect(await openFor(a)).toBe(1);
      expect(await openFor(b)).toBe(1);
    });

    it(`[${mode}] flat /mcp/tools: two actors get their own session (no collision on http-default); the same actor again gets the SAME one`, async () => {
      SESSION_CONFIG.resolverMode = mode;
      const a = `f-a-${mode}-${STAMP}`;
      const b = `f-b-${mode}-${STAMP}`;
      const sa = await flat('session_start', a);
      const sb = await flat('session_start', b);
      expect(sa).toBeTruthy();
      expect(sb).toBeTruthy();
      expect(sb).not.toBe(sa);
      expect(await rowOf(sa)).toMatchObject({ actor: a, connection_id: null });
      expect(await rowOf(sb)).toMatchObject({ actor: b, connection_id: null });
      ActiveSessionStore.clearAll();
      expect(await flat('session_start', a)).toBe(sa);
      expect(await openFor(a)).toBe(1);
    });
  }
});

describe('declared X-Connection-ID in mode connection: each connection owns its session', () => {
  it('streamable c1/c2, same actor: own sessions keyed by the declared id; end from c2 leaves c1 open', async () => {
    SESSION_CONFIG.resolverMode = 'connection';
    const x = `s-x-${STAMP}`;
    const c1 = `c1-${STAMP}`;
    const c2 = `c2-${STAMP}`;
    const k1 = await streamable(x, c1);
    const s1 = await k1.session('start');
    const k2 = await streamable(x, c2);
    const s2 = await k2.session('start');
    expect(s2).not.toBe(s1);
    expect(await rowOf(s1)).toMatchObject({ actor: x, connection_id: c1 });
    expect(await rowOf(s2)).toMatchObject({ actor: x, connection_id: c2 });
    ActiveSessionStore.clearAll();
    expect(await k2.session('end')).toBe(s2);
    expect((await rowOf(s2)).ended_at).not.toBeNull();
    expect((await rowOf(s1)).ended_at).toBeNull();
  });

  it('flat c3/c4, same actor: own sessions; end from c4 leaves c3 open', async () => {
    SESSION_CONFIG.resolverMode = 'connection';
    const y = `f-y-${STAMP}`;
    const s3 = await flat('session_start', y, `c3-${STAMP}`);
    const s4 = await flat('session_start', y, `c4-${STAMP}`);
    expect(s4).not.toBe(s3);
    expect(await rowOf(s3)).toMatchObject({ actor: y, connection_id: `c3-${STAMP}` });
    ActiveSessionStore.clearAll();
    expect(await flat('session_end', y, `c4-${STAMP}`)).toBe(s4);
    expect((await rowOf(s4)).ended_at).not.toBeNull();
    expect((await rowOf(s3)).ended_at).toBeNull();
  });
});
