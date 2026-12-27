/**
 * READ-ONLY API TOKENS: a `read`-role mdl_ token may call only ops the registry classifies
 * read; every other op is refused 403 [TOKEN_SCOPE_READ_ONLY] on BOTH surfaces.
 *
 * Boots the SHIPPED `new MandrelMcpServer()` with its real transports, real DB and the real
 * api_tokens verifier (rows inserted for synthetic plaintexts, as httpTransportTokenRole does),
 * and drives the flat surface (POST /mcp/tools/:tool) and the streamable surface (POST /mcp
 * through the SDK client). Written to pass with or without MCP_AUTH_TOKEN /
 * MCP_BRIDGE_AUTH_ENABLED in the invoking environment: it stubs its own.
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

import { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { db } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { hashApiToken } from '../services/apiTokenAuth.js';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

const STAMP = Date.now();
const OWNER = '7e3c5a10-0000-4000-8000-0000000000a1';
const STATIC_TOKEN = `static-token-${STAMP}-not-a-real-secret`;
const TOKENS = {
  read: `mdl_ro-read-${STAMP}-synthetic`,
  full: `mdl_ro-full-${STAMP}-synthetic`,
  revoked: `mdl_ro-revoked-${STAMP}-synthetic`,
  unknown: `mdl_ro-unknown-${STAMP}-no-row`,
} as const;
const ALL_PLAINTEXTS = [...Object.values(TOKENS), STATIC_TOKEN];

type Cred = keyof typeof TOKENS | 'static';
const bearerFor = (c: Cred): string => (c === 'static' ? STATIC_TOKEN : TOKENS[c]);

let projectId: string;
let baseUrl: string;
let health: { start(): Promise<number>; stop(): Promise<void>; address(): unknown };
const clients: Client[] = [];
const loggedArgs: unknown[][] = [];

interface Outcome { status: number; isError: boolean; text: string }

async function callFlat(c: Cred, tool: string, args: Record<string, unknown>): Promise<Outcome> {
  const res = await fetch(`${baseUrl}/mcp/tools/${tool}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerFor(c)}`,
      'X-Connection-ID': `conn-flat-${c}-${STAMP}`,
      'X-Actor-ID': `actor-${c}`,
    },
    body: JSON.stringify({ arguments: args }),
  });
  const body: any = await res.json().catch(() => ({}));
  const result = body.result ?? body;
  return { status: res.status, isError: Boolean(result?.isError) || res.status >= 400, text: JSON.stringify(result?.content ?? body) };
}

async function callStreamable(c: Cred, tool: string, args: Record<string, unknown>): Promise<Outcome> {
  const client = new Client({ name: `ro-${c}`, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${bearerFor(c)}`, 'X-Connection-ID': `conn-stream-${c}-${STAMP}`, 'X-Actor-ID': `actor-${c}` } },
  });
  await client.connect(transport);
  clients.push(client);
  const result: any = await client.callTool({ name: tool, arguments: args });
  return { status: 200, isError: Boolean(result?.isError), text: JSON.stringify(result?.content ?? result) };
}

const taskCount = async (): Promise<number> =>
  Number((await db.query('SELECT count(*)::int AS n FROM tasks WHERE project_id = $1', [projectId])).rows[0].n);

const createArgs = (title: string) => ({ projectId, title, type: 'general' });

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  vi.stubEnv('MCP_AUTH_TOKEN', STATIC_TOKEN);
  vi.stubEnv('MCP_BRIDGE_AUTH_ENABLED', 'true');
  vi.stubEnv('MCP_ALLOWED_HOSTS', `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`);
  vi.stubEnv('MANDREL_AIDIS_MCP_PORT', String(port));
  vi.stubEnv('AIDIS_SKIP_BACKGROUND', 'true');
  vi.stubEnv('AIDIS_SKIP_STDIO', 'true');

  projectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'read only token scope') RETURNING id`, [`ro-token-${STAMP}`])).rows[0].id;
  await db.query(`INSERT INTO principals (id, username, email, password_hash, role, is_active)
    VALUES ($1, 'ro-owner', 'ro-owner@example.test', 'x', 'admin', true) ON CONFLICT (id) DO NOTHING`, [OWNER]);
  const rows: Array<[string, string, string, boolean]> = [
    ['read', TOKENS.read, 'read', false], ['full', TOKENS.full, 'full', false], ['revoked', TOKENS.revoked, 'read', true],
  ];
  for (const [name, plaintext, role, revoked] of rows) {
    await db.query(
      `INSERT INTO api_tokens (user_id, name, token_hash, display_prefix, role, revoked_at) VALUES ($1, $2, $3, 'mdl_ro', $4, ${revoked ? 'now()' : 'NULL'})`,
      [OWNER, `ro-${name}-${STAMP}`, hashApiToken(plaintext), role]);
  }

  // Spy the logger as METHODS (not level-filtered output): every argument of every call.
  for (const m of ['debug', 'info', 'warn', 'error'] as const) {
    const real = (logger[m] as (...a: unknown[]) => unknown).bind(logger);
    vi.spyOn(logger, m).mockImplementation(((...a: unknown[]) => { loggedArgs.push(a); return real(...a); }) as never);
  }

  const { default: MandrelMcpServer } = await import('../server/MandrelMcpServer.js');
  const server = new MandrelMcpServer();
  health = (server as unknown as { healthServer: typeof health }).healthServer;
  const bound = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? bound}`;
}, 60000);

afterAll(async () => {
  for (const c of clients) { try { await c.close(); } catch { /* best effort */ } }
  try { await health?.stop(); } catch { /* best effort */ }
  vi.restoreAllMocks();
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
  await db.query('DELETE FROM api_tokens WHERE user_id = $1', [OWNER]);
  await db.query('DELETE FROM principals WHERE id = $1', [OWNER]);
  vi.unstubAllEnvs();
});

describe('(1) a read token is refused on both surfaces and nothing is written', () => {
  test('flat task_create, flat task gateway create, streamable task gateway create', async () => {
    const before = await taskCount();

    const flat = await callFlat('read', 'task_create', createArgs('ro flat'));
    expect(flat.status).toBe(403);
    expect(flat.text).toContain('[TOKEN_SCOPE_READ_ONLY]');
    expect(flat.text).toContain('read');

    const flatGw = await callFlat('read', 'task', { action: 'create', ...createArgs('ro flat gateway') });
    expect(flatGw.status).toBe(403);
    expect(flatGw.text).toContain('[TOKEN_SCOPE_READ_ONLY]');

    const stream = await callStreamable('read', 'task', { action: 'create', ...createArgs('ro stream') });
    expect(stream.isError).toBe(true);
    expect(stream.text).toContain('[TOKEN_SCOPE_READ_ONLY]');

    expect(await taskCount()).toBe(before);
  });
});

describe('(2) reads and other credentials still work', () => {
  test('the read token lists tasks on both surfaces', async () => {
    const flat = await callFlat('read', 'task_list', { projectId });
    expect(flat.status).toBe(200);
    expect(flat.isError).toBe(false);
    const stream = await callStreamable('read', 'task', { action: 'list', projectId });
    expect(stream.isError).toBe(false);
  });

  test.each(['full', 'static'] as const)('%s credential creates a task flat and through the gateway', async (cred) => {
    const flat = await callFlat(cred, 'task_create', createArgs(`ro ${cred} flat`));
    expect(flat.status).toBe(200);
    expect(flat.isError).toBe(false);
    expect((await db.query('SELECT 1 FROM tasks WHERE project_id = $1 AND title = $2', [projectId, `ro ${cred} flat`])).rowCount).toBe(1);

    const stream = await callStreamable(cred, 'task', { action: 'create', ...createArgs(`ro ${cred} stream`) });
    expect(stream.isError).toBe(false);
    expect((await db.query('SELECT 1 FROM tasks WHERE project_id = $1 AND title = $2', [projectId, `ro ${cred} stream`])).rowCount).toBe(1);
  });
});

describe('(4) revoked and unknown tokens are 401', () => {
  test.each(['revoked', 'unknown'] as const)('%s token: flat task_list and POST /mcp are 401', async (cred) => {
    const flat = await callFlat(cred, 'task_list', { projectId });
    expect(flat.status).toBe(401);
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${bearerFor(cred)}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(401);
  });
});

describe('(5) no token plaintext reaches any logger method', () => {
  test('no logger argument and no refusal text carries a test token', async () => {
    const refusal = await callFlat('read', 'task_create', createArgs('ro log probe'));
    expect(refusal.status).toBe(403);
    expect(loggedArgs.length).toBeGreaterThan(0);
    const serialised = JSON.stringify(loggedArgs, (_k, v) => (v instanceof Error ? `${v.message}\n${v.stack}` : v));
    for (const t of ALL_PLAINTEXTS) {
      expect(serialised).not.toContain(t);
      expect(refusal.text).not.toContain(t);
    }
  });
});
