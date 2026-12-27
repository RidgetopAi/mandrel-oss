/**
 * HTTP transports must hand tokenRole + loopId to routeExecutor.
 *
 * The defect: MandrelMcpServer.executeMcpTool rebuilt the call context as
 * { connectionId, identified, actor, projectBinding } and DROPPED `loopId` (X-Loop-ID) and
 * `tokenRole` (the scoped API token's role) between both HTTP transports and routeExecutor,
 * so the scoped-token checks on punch writes saw no role. Every existing test calls
 * routeExecutor directly and could not see it.
 *
 * This boots the SHIPPED `new MandrelMcpServer()` with its REAL transports (its own
 * HealthServer + RemoteMcpTransport + executeMcpTool), real DB, real api_tokens verifier, and
 * drives BOTH surfaces — flat POST /mcp/tools/:tool and streamable POST /mcp (SDK client):
 *   (1) the tasks handler observes the token's role and the declared X-Loop-ID;
 *   (2) the punch-write role check behaves per role: a forbidden write is refused with
 *       PUNCH_TOKEN_ROLE_REFUSED (row unchanged), an allowed one succeeds (row changed).
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

import { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { ambientTokenRole } from '../services/effectiveProjectScope.js';
import { PUNCH_RULES_CONFIG } from '../config/taskStageConfig.js';
import { hashApiToken } from '../services/apiTokenAuth.js';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

const STAMP = Date.now();
const U = '9128b0c3-0000-4000-8000-9128b0c300a1';
const SHA = 'b'.repeat(40);
const LOOP = `loop-9128-${STAMP}`;
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;
const tokens: Record<'worker' | 'critic', string> = { worker: 'mdl_9128-worker', critic: 'mdl_9128-critic' };

let projectId: string;
let baseUrl: string;
let health: { start(): Promise<number>; stop(): Promise<void>; address(): unknown };

type Seen = { tool: string; tokenRole: unknown; ctxTokenRole: unknown; ctxLoopId: unknown };
const seen: Seen[] = [];

const build = () => ({ sha: SHA, actor: 'alice', role: 'worker' });
const verdict = () => ({ result: 'PASS', sha: SHA, actor: 'bob', role: 'critic' });

async function makeTask(stage: string, punch: Record<string, unknown> | null): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'http token role', 'general', 'medium', 'todo', $2, $3::jsonb) RETURNING id`,
    [projectId, stage, JSON.stringify(punch ? { punch } : {})]);
  return r.rows[0].id;
}
const row = async (id: string) =>
  (await db.query('SELECT stage, metadata FROM tasks WHERE id = $1', [id])).rows[0];

/** Normalised result of a tool call over a transport. */
interface Outcome { isError: boolean; code?: string; text: string }

async function callFlat(role: 'worker' | 'critic', tool: string, args: Record<string, unknown>): Promise<Outcome> {
  const res = await fetch(`${baseUrl}/mcp/tools/${tool}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tokens[role]}`,
      'X-Connection-ID': `conn-flat-${role}-${STAMP}`,
      'X-Actor-ID': `actor-${role}`,
      'X-Loop-ID': LOOP,
    },
    body: JSON.stringify({ arguments: args }),
  });
  const body: any = await res.json();
  const result = body.result ?? body;
  return {
    isError: Boolean(result?.isError),
    code: result?.structuredContent?.code,
    text: JSON.stringify(result?.content ?? body),
  };
}

const clients: Client[] = [];
async function callStreamable(role: 'worker' | 'critic', tool: string, args: Record<string, unknown>): Promise<Outcome> {
  const client = new Client({ name: `t9128-${role}`, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${tokens[role]}`,
        'X-Connection-ID': `conn-stream-${role}-${STAMP}`,
        'X-Actor-ID': `actor-${role}`,
        'X-Loop-ID': LOOP,
      },
    },
  });
  await client.connect(transport);
  clients.push(client);
  const result: any = await client.callTool({ name: tool, arguments: args });
  return {
    isError: Boolean(result?.isError),
    code: result?.structuredContent?.code,
    text: JSON.stringify(result?.content ?? result),
  };
}

const TRANSPORTS = [
  ['flat /mcp/tools', callFlat],
  ['streamable /mcp', callStreamable],
] as const;

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  vi.stubEnv('MCP_AUTH_TOKEN', 'static-token-9128-not-a-real-secret');
  vi.stubEnv('MCP_BRIDGE_AUTH_ENABLED', 'true');
  vi.stubEnv('MCP_ALLOWED_HOSTS', `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`);
  vi.stubEnv('MANDREL_AIDIS_MCP_PORT', String(port));
  vi.stubEnv('AIDIS_SKIP_BACKGROUND', 'true');
  vi.stubEnv('AIDIS_SKIP_STDIO', 'true');

  PUNCH_RULES_CONFIG.mode = 'enforce';

  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'http token role') RETURNING id`, [`http-token-role-${STAMP}`]);
  projectId = p.rows[0].id;
  await db.query(`INSERT INTO principals (id, username, email, password_hash, role, is_active)
    VALUES ($1, 't9128-owner', 't9128@example.test', 'x', 'admin', true) ON CONFLICT (id) DO NOTHING`, [U]);
  for (const role of ['worker', 'critic'] as const) {
    await db.query(`INSERT INTO api_tokens (user_id, name, token_hash, display_prefix, role) VALUES ($1, $2, $3, 'mdl_9128', $4)`,
      [U, `t9128-${role}`, hashApiToken(tokens[role]), role]);
  }

  // Observe what the tasks HANDLER receives — wrapping, not replacing, the shipped handler.
  const realUpdate = tasksRoutes.handleUpdate.bind(tasksRoutes);
  vi.spyOn(tasksRoutes, 'handleUpdate').mockImplementation(async (args: any, ctx?: any) => {
    seen.push({ tool: 'task_update', tokenRole: ambientTokenRole(), ctxTokenRole: ctx?.tokenRole, ctxLoopId: ctx?.loopId });
    return realUpdate(args, ctx);
  });

  // THE SHIPPED SERVER with its own real transports (not a stub executor).
  const { default: MandrelMcpServer } = await import('../server/MandrelMcpServer.js');
  const server = new MandrelMcpServer();
  health = (server as unknown as { healthServer: typeof health }).healthServer;
  const bound = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? bound}`;
});

afterEach(() => { seen.length = 0; });

afterAll(async () => {
  for (const c of clients) { try { await c.close(); } catch { /* best effort */ } }
  try { await health?.stop(); } catch { /* best effort */ }
  PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE;
  vi.restoreAllMocks();
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
  await db.query('DELETE FROM api_tokens WHERE user_id = $1', [U]);
  await db.query('DELETE FROM principals WHERE id = $1', [U]);
  vi.unstubAllEnvs();
});

describe.each(TRANSPORTS)('%s', (_name, call) => {
  test('tasks handler observes the token role and X-Loop-ID', async () => {
    const id = await makeTask('claimed', null);
    for (const role of ['worker', 'critic'] as const) {
      seen.length = 0;
      await call(role, 'task_update', { projectId, taskId: id, status: 'in_progress' });
      expect(seen).toHaveLength(1);
      expect(seen[0].tokenRole).toBe(role);
      expect(seen[0].ctxTokenRole).toBe(role);
      expect(seen[0].ctxLoopId).toBe(LOOP);
    }
  });

  test('worker token: verdict write refused with PUNCH_TOKEN_ROLE_REFUSED, row unchanged', async () => {
    const id = await makeTask('verifying', { build: build() });
    const before = await row(id);
    const r = await call('worker', 'task_update', { projectId, taskId: id, punch: { verdict: verdict() } });
    expect(r.isError).toBe(true);
    expect(r.code).toBe('PUNCH_TOKEN_ROLE_REFUSED');
    expect(r.text).toMatch(/may not write punch\.verdict/);
    expect((await row(id)).metadata).toEqual(before.metadata);
  });

  test('worker token: build write allowed, role stamped from the token', async () => {
    const id = await makeTask('claimed', null);
    const r = await call('worker', 'task_update', { projectId, taskId: id, stage: 'verifying', punch: { build: { ...build(), role: 'critic' } } });
    expect(r.isError).toBe(false);
    const after = await row(id);
    expect(after.stage).toBe('verifying');
    expect(after.metadata.punch.build.role).toBe('worker');
  });

  test('critic token: build write refused with PUNCH_TOKEN_ROLE_REFUSED, row unchanged', async () => {
    const id = await makeTask('verifying', null);
    const r = await call('critic', 'task_update', { projectId, taskId: id, punch: { build: build() } });
    expect(r.isError).toBe(true);
    expect(r.code).toBe('PUNCH_TOKEN_ROLE_REFUSED');
    expect((await row(id)).metadata.punch).toBeUndefined();
  });

  test('critic token: verdict write allowed, role stamped critic', async () => {
    const id = await makeTask('verifying', { build: build() });
    const r = await call('critic', 'task_update', { projectId, taskId: id, punch: { verdict: { ...verdict(), role: 'worker' } } });
    expect(r.isError).toBe(false);
    expect((await row(id)).metadata.punch.verdict.role).toBe('critic');
  });
});
