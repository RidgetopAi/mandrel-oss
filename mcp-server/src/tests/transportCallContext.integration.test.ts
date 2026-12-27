/**
 * The flat transport builds a CallContext per call (W3.2 punch 8, shadow: carried, never
 * read) — driven through the REAL flat route (POST /mcp/tools/<tool>) on a STARTED health
 * server over a real migrated scratch database, with the shipped bearer guards.
 *
 * The context is captured from the AMBIENT scope by a test-only spy on a function every call
 * reaches inside routeExecutor's scope (enforceCallerIdentity) — there is no production seam.
 *
 *   1. declared headers / credential kind / principal row / entry, for the static token with
 *      all four headers, the static token with none, and a valid API token;
 *   2. fail-safe: a throwing principal resolution, and a throwing fromTransport, leave the
 *      HTTP status + body byte-identical to an unmutated run, `call` undefined on the ambient
 *      scope, and the summary's none-built cell up by one;
 *   3. the hourly call summary: one cell per distinct call shape, flushed once, and the
 *      emitted line carries no header value, token or argument text.
 *
 * Env is set with vi.stubEnv in beforeAll and restored in afterAll (inside a finally).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';
import type { CallContext } from '../identity/callContext.js';
import type { ProjectScopeContext } from '../services/effectiveProjectScope.js';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

const SCRATCH = requireScratchDb('TCC');
const STATIC_TOKEN = 'test-static-token-for-transport-call-context';
const PROJECT_NAME = 'transport-call-ctx-project';
const U_OWNER = '8c0c0000-0000-4000-8000-8c0c000000a1';
const API_TOKEN = `mdl_${randomBytes(32).toString('base64url')}`;
const SENT_ACTOR = 'declared-handle-tcc-17';

let pool: Pool;
let baseUrl = '';
let health: { stop(): Promise<void>; start(): Promise<number>; address(): unknown };
let apiTokenId = '';
let instanceRowId = '';
let scopes: Array<ProjectScopeContext | undefined> = [];
const restore: Array<() => void> = [];

type Mods = {
  summary: typeof import('../identity/callSummary.js');
  resolver: typeof import('../identity/principalResolver.js');
  callContext: typeof import('../identity/callContext.js');
  logger: typeof import('../utils/logger.js');
};
let mods: Mods;

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

async function callTool(
  tool: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
  bearer: string = STATIC_TOKEN
): Promise<{ status: number; body: string }> {
  const res = await fetch(`${baseUrl}/mcp/tools/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, ...headers },
    body: JSON.stringify({ arguments: args }),
  });
  return { status: res.status, body: await res.text() };
}

/** The CallContext the ambient scope of the LAST call carried (undefined = none). */
const lastCall = (): CallContext | undefined => scopes[scopes.length - 1]?.call;

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  const env: Record<string, string> = {
    DATABASE_NAME: SCRATCH.name,
    DATABASE_USER: SCRATCH.user,
    DATABASE_PASSWORD: SCRATCH.password,
    DATABASE_HOST: SCRATCH.host,
    DATABASE_PORT: SCRATCH.port,
    AIDIS_SKIP_BACKGROUND: 'true',
    AIDIS_SKIP_STDIO: 'true',
    MCP_AUTH_TOKEN: STATIC_TOKEN,
    MCP_BRIDGE_AUTH_ENABLED: 'true',
    MCP_ALLOWED_HOSTS: `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`,
    MANDREL_AIDIS_MCP_PORT: String(port),
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);

  pool = new Pool({
    user: SCRATCH.user, host: SCRATCH.host, database: SCRATCH.name,
    password: SCRATCH.password, port: parseInt(SCRATCH.port, 10),
  });
  await pool.query('DELETE FROM api_tokens WHERE user_id = $1', [U_OWNER]);
  await pool.query('DELETE FROM principals WHERE id = $1', [U_OWNER]);
  await pool.query(
    `INSERT INTO principals (id, username, email, password_hash, role, is_active)
     VALUES ($1,'tccowner','tccowner@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`,
    [U_OWNER]
  );
  const t = await pool.query(
    `INSERT INTO api_tokens (user_id, name, token_hash, display_prefix) VALUES ($1,'tcc',$2,$3) RETURNING id`,
    [U_OWNER, sha(API_TOKEN), API_TOKEN.slice(0, 12)]
  );
  apiTokenId = t.rows[0].id;
  instanceRowId = (await pool.query(`SELECT id FROM principals WHERE kind = 'service' AND is_active = true`)).rows[0].id;
  await pool.query(`INSERT INTO projects (name) VALUES ($1) ON CONFLICT DO NOTHING`, [PROJECT_NAME]);

  mods = {
    summary: await import('../identity/callSummary.js'),
    resolver: await import('../identity/principalResolver.js'),
    callContext: await import('../identity/callContext.js'),
    logger: await import('../utils/logger.js'),
  };
  const guard = await import('../services/callerIdentityGuard.js');
  const scope = await import('../services/effectiveProjectScope.js');
  const realGuard = guard.enforceCallerIdentity;
  const spy = vi.spyOn(guard, 'enforceCallerIdentity').mockImplementation((...a) => {
    scopes.push(scope.currentProjectScope());
    return realGuard(...a);
  });
  restore.push(() => spy.mockRestore());

  const { routeExecutor } = await import('../routes/index.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');
  health = new HealthServer(
    routeExecutor as never,
    new RemoteMcpTransport({ executeMcpTool: routeExecutor as never, getServerStatus: async () => ({ version: 'test' }) })
  ) as never;
  const started = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? started}`;
}, 120000);

afterAll(async () => {
  try {
    for (const r of restore.reverse()) r();
    if (health) await health.stop();
    if (pool) {
      await pool.query('DELETE FROM api_tokens WHERE user_id = $1', [U_OWNER]);
      await pool.query('DELETE FROM principals WHERE id = $1', [U_OWNER]);
      await pool.query('DELETE FROM projects WHERE name = $1', [PROJECT_NAME]);
      await pool.end();
    }
    const { db } = await import('../config/database.js');
    await db.end().catch(() => {});
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  scopes = [];
  mods.summary.flushCallSummary();
});

describe('the flat route carries a CallContext per call (shadow)', () => {
  it('static token + all four headers: declared carries all four, credential static, principal = the instance row, entry flat', async () => {
    const r = await callTool('mandrel_ping', {}, {
      'X-Actor-ID': SENT_ACTOR,
      'X-Connection-ID': 'conn-tcc-1',
      'X-Loop-ID': 'loop-tcc-1',
      'X-Mandrel-Project': PROJECT_NAME,
    });
    expect(r.status).toBe(200);
    const call = lastCall()!;
    expect(call).toBeDefined();
    expect(call.entry).toBe('flat');
    expect(call.declared).toEqual({
      handle: SENT_ACTOR,
      connectionId: 'conn-tcc-1',
      loopId: 'loop-tcc-1',
      projectBinding: PROJECT_NAME,
    });
    expect(call.credential.kind).toBe('static');
    expect(call.principal).toMatchObject({ status: 'resolved', id: instanceRowId, kind: 'service' });
    expect(call.connectionKey).toBe(`${instanceRowId}|conn-tcc-1`);
    expect(call.connectionKind).toBe('declared');
  });

  it('static token, none of the four headers: declared has no keys, same principal, connectionKey null', async () => {
    const r = await callTool('mandrel_ping', {});
    expect(r.status).toBe(200);
    const call = lastCall()!;
    expect(call.entry).toBe('flat');
    expect(Object.keys(call.declared)).toEqual([]);
    expect(call.credential.kind).toBe('static');
    expect(call.principal).toMatchObject({ status: 'resolved', id: instanceRowId });
    expect(call.connectionKey).toBeNull();
  });

  it('a valid API token: credential api_token (with its token id), principal = the token owner row', async () => {
    const r = await callTool('mandrel_ping', {}, { 'X-Connection-ID': 'conn-tcc-2' }, API_TOKEN);
    expect(r.status).toBe(200);
    const call = lastCall()!;
    expect(call.credential.kind).toBe('api_token');
    expect(call.credential.id).toBe(apiTokenId);
    expect(call.principal).toMatchObject({ status: 'resolved', id: U_OWNER });
    expect(call.principal.status === 'resolved' && call.principal.id).not.toBe(instanceRowId);
  });

  it('with the bridge guard OFF nothing is checked: credential none, principal still the instance row', async () => {
    vi.stubEnv('MCP_BRIDGE_AUTH_ENABLED', 'false');
    try {
      const res = await fetch(`${baseUrl}/mcp/tools/mandrel_ping`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ arguments: {} }),
      });
      expect(res.status).toBe(200);
      expect(lastCall()!.credential.kind).toBe('none');
    } finally {
      vi.stubEnv('MCP_BRIDGE_AUTH_ENABLED', 'true');
    }
  });
});

describe('a build failure refuses the call (503) and is still counted', () => {
  const TOOLS: Array<[string, Record<string, unknown>]> = [
    ['mandrel_ping', { message: 'fixed' }],
    ['mandrel_ping', { message: 'second' }], // project-independent: a project read differs with and without a CallContext
  ];

  async function snapshot(): Promise<Array<{ status: number; body: string }>> {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      const out = [];
      for (const [tool, args] of TOOLS) out.push(await callTool(tool, args, { 'X-Connection-ID': 'conn-failsafe' }));
      return out;
    } finally {
      vi.useRealTimers();
    }
  }

  const noneBuilt = (cells: ReturnType<typeof mods.summary.flushCallSummary>['cells']) =>
    cells.filter((c) => c.principal === 'none-built').reduce((n, c) => n + c.count, 0);

  it('control: the unmutated run builds a context for both tools', async () => {
    const control = await snapshot();
    expect(control.map((c) => c.status)).toEqual([200, 200]);
    expect(lastCall()).toBeDefined();
    expect(noneBuilt(mods.summary.flushCallSummary().cells)).toBe(0);
  });

  it.each([
    ['principal resolution throws', () => vi.spyOn(mods.resolver, 'getPrincipalResolver').mockReturnValue({
      resolve: async () => { throw new Error('loader exploded'); },
    })],
    ['fromTransport throws', () => vi.spyOn(mods.callContext, 'fromTransport').mockImplementation(() => {
      throw new Error('builder exploded');
    })],
  ])('%s: refused 503 `[CALL_CONTEXT_UNAVAILABLE]` (formerly ran with call undefined), no handler runs, none-built +1 per call', async (_label, arm) => {
    const control = await snapshot();
    mods.summary.flushCallSummary();
    scopes = [];

    const spy = arm();
    let mutated;
    try {
      mutated = await snapshot();
    } finally {
      spy.mockRestore();
    }
    expect(mutated.map((m) => m.status)).toEqual([503, 503]);
    expect(mutated).not.toEqual(control);
    for (const m of mutated) expect(JSON.parse(m.body).result.content[0].text.startsWith('[CALL_CONTEXT_UNAVAILABLE]')).toBe(true);
    expect(scopes).toHaveLength(0); // the router was never reached
    const flushed = mods.summary.flushCallSummary();
    expect(noneBuilt(flushed.cells)).toBe(TOOLS.length);
    expect(flushed.calls).toBe(TOOLS.length);
  });
});

describe('the hourly call summary', () => {
  it('counts each distinct call in its own cell, resets on flush, and the line carries no value', async () => {
    const infoLines: string[] = [];
    const spy = vi.spyOn(mods.logger.logger, 'info').mockImplementation((...a: unknown[]) => {
      infoLines.push(JSON.stringify(a));
    });
    try {
      await callTool('context_get_recent', { limit: 1 }, { 'X-Connection-ID': 'conn-sum-1', 'X-Actor-ID': SENT_ACTOR });
      await callTool('project_list', {});

      const flushed = mods.summary.flushCallSummary();
      expect(flushed.calls).toBe(2);
      expect(flushed.cells).toHaveLength(2);
      expect(flushed.cells).toEqual(
        expect.arrayContaining([
          { entry: 'flat', credential: 'static', principal: 'resolved', identified: true, explicitProject: false, effect: 'read', count: 1 },
          { entry: 'flat', credential: 'static', principal: 'resolved', identified: false, explicitProject: false, effect: 'read', count: 1 },
        ])
      );
      expect(mods.summary.flushCallSummary()).toMatchObject({ calls: 0, cells: [], scope: { refusals: 0, missingContext: 0 } });

      // The EMITTED line, after one more identified call carrying a header value and an argument.
      await callTool('context_search', { query: 'a unique query text 7731' }, { 'X-Connection-ID': 'conn-sum-2', 'X-Actor-ID': SENT_ACTOR }, STATIC_TOKEN);
      infoLines.length = 0;
      mods.summary.emitCallSummary();
      expect(infoLines).toHaveLength(1);
      const line = infoLines[0];
      expect(line).toContain('call-summary');
      for (const forbidden of [SENT_ACTOR, 'conn-sum', STATIC_TOKEN, API_TOKEN, 'unique query text']) {
        expect(line).not.toContain(forbidden);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('an explicit project argument is its own cell', async () => {
    await callTool('project_info', { project: PROJECT_NAME }, { 'X-Connection-ID': 'conn-sum-3' });
    const { cells } = mods.summary.flushCallSummary();
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ entry: 'flat', explicitProject: true, identified: true });
  });
});
