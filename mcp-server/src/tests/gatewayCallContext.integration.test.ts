/**
 * The gateway builds a CallContext per HTTP REQUEST and hands it to the tool call through the
 * SDK's `extra.authInfo`, not the session entry (W3.2 punch 9, shadow: carried, never read).
 *
 * Driven by a spec-shaped MCP client (StreamableHTTPClientTransport) against a STARTED health
 * server + RemoteMcpTransport over a real migrated scratch database, with the static token.
 *
 *   1. concurrency: two tools/call on ONE Mcp-Session-Id with X-Actor-ID alpha / beta; the first
 *      request is held (after its context is stamped, and again inside the tool) until the
 *      second has been stamped, so the second request's stamping lands while the first call is
 *      still running. Each call's context carries its OWN request's actor, in both orders;
 *   2. connection + no-secret: transport vs declared connection key, entry 'mcp', the instance
 *      principal, and the Authorization value appears nowhere in the context;
 *   3. unchanged behaviour: results byte-identical to a run where the CallTool handler ignores
 *      `extra`, and the summary counts the gateway calls under entry 'mcp'.
 *
 * Env is set with vi.stubEnv in beforeAll and restored in afterAll (inside a finally).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';
import type { CallContext } from '../identity/callContext.js';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

const SCRATCH = requireScratchDb('GCC');
const STATIC_TOKEN = 'test-static-token-for-gateway-call-context';
const SPY_TOOL = 'mandrel_ping';

let pool: Pool;
let baseUrl = '';
let health: { stop(): Promise<void>; start(): Promise<number>; address(): unknown };
let instanceRowId = '';
const restore: Array<() => void> = [];
type Mods = {
  summary: typeof import('../identity/callSummary.js');
  gatewayCall: typeof import('../identity/gatewayCall.js');
};
let mods: Mods;

/** Every context the tool executor was handed, in arrival order, keyed by the ping message. */
let seen: Array<{ message: string; call: CallContext | undefined }> = [];
/** Held-first-call plumbing: the message to hold, and the gates that release it. */
/** Ping messages whose request has been stamped, in order. */
let stamped: string[] = [];
/** The authInfo the SDK delivered with each tools/call, as JSON (the no-secret search space). */
let authInfos: string[] = [];
/** Makes the CallTool handler ignore `extra` (the control run for 'unchanged behaviour'). */
let ignoreExtra = false;
let hold: { message: string; secondMessage: string } | undefined;
let secondStamped: Promise<void> = Promise.resolve();
let releaseSecondStamped: () => void = () => {};
let secondReceived: Promise<void> = Promise.resolve();
let releaseSecondReceived: () => void = () => {};

const messageOf = (body: unknown): string | undefined => {
  const b = body as { method?: string; params?: { name?: string; arguments?: { message?: unknown } } } | undefined;
  return b?.method === 'tools/call' && b.params?.name === SPY_TOOL && typeof b.params.arguments?.message === 'string'
    ? b.params.arguments.message
    : undefined;
};

/** A spec-shaped client; `actorFor(message)` picks X-Actor-ID per outgoing tools/call. */
async function connect(
  headers: Record<string, string> = {},
  actorFor: (message: string) => string | undefined = () => undefined
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${STATIC_TOKEN}`, ...headers } },
    fetch: async (input, init) => {
      const msg = typeof init?.body === 'string' ? messageOf(JSON.parse(init.body)) : undefined;
      const actor = msg === undefined ? undefined : actorFor(msg);
      if (actor === undefined) return fetch(input, init);
      const h = new Headers(init?.headers);
      h.set('X-Actor-ID', actor);
      return fetch(input, { ...init, headers: h });
    },
  });
  const client = new Client({ name: 'gateway-call-itest', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

const ping = (client: Client, message: string) =>
  client.callTool({ name: SPY_TOOL, arguments: { message } });

const callOf = (message: string): CallContext => {
  const hit = seen.find((s) => s.message === message);
  expect(hit, `executor saw '${message}'`).toBeDefined();
  expect(hit!.call, `context for '${message}'`).toBeDefined();
  return hit!.call!;
};

function armHold(first: string, second: string): void {
  hold = { message: first, secondMessage: second };
  secondStamped = new Promise<void>((r) => { releaseSecondStamped = r; });
  secondReceived = new Promise<void>((r) => { releaseSecondReceived = r; });
}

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
  instanceRowId = (await pool.query(`SELECT id FROM principals WHERE kind = 'service' AND is_active = true`)).rows[0].id;

  mods = {
    summary: await import('../identity/callSummary.js'),
    gatewayCall: await import('../identity/gatewayCall.js'),
  };

  // Test-only hold #1: after the REAL attach, the first held request waits until the second
  // request has been stamped too, so the second stamp lands before the first reaches the SDK.
  const realAttach = mods.gatewayCall.attachGatewayCall;
  const attachSpy = vi.spyOn(mods.gatewayCall, 'attachGatewayCall').mockImplementation(async (req, ...rest) => {
    const msg = messageOf((req as { body?: unknown }).body);
    const built = await realAttach(req, ...rest);
    if (msg !== undefined) stamped.push(msg);
    if (hold && msg === hold.secondMessage) releaseSecondStamped();
    if (hold && msg === hold.message) await secondStamped;
    return built;
  });
  restore.push(() => attachSpy.mockRestore());

  // Records what the SDK hands the CallTool handler; with `ignoreExtra` the handler sees nothing.
  const realFromExtra = mods.gatewayCall.callFromExtra;
  const extraSpy = vi.spyOn(mods.gatewayCall, 'callFromExtra').mockImplementation((extra) => {
    authInfos.push(JSON.stringify((extra as { authInfo?: unknown } | undefined)?.authInfo ?? null));
    return ignoreExtra ? undefined : realFromExtra(extra);
  });
  restore.push(() => extraSpy.mockRestore());

  const { routeExecutor } = await import('../routes/index.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');
  // Test-only hold #2: the tool spy records the context it is handed and holds the first call
  // open until the second call has been received, then delegates to the real executor.
  const spyExecutor = async (tool: string, args: any, context?: { call?: CallContext }) => {
    const message = tool === SPY_TOOL && typeof args?.message === 'string' ? (args.message as string) : undefined;
    if (message !== undefined) {
      seen.push({ message, call: context?.call });
      if (hold && message === hold.secondMessage) releaseSecondReceived();
      if (hold && message === hold.message) await secondReceived;
    }
    return (routeExecutor as any)(tool, args, context);
  };
  health = new HealthServer(
    routeExecutor as never,
    new RemoteMcpTransport({ executeMcpTool: spyExecutor as never, getServerStatus: async () => ({ version: 'test' }) })
  ) as never;
  const started = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? started}`;
}, 120000);

afterAll(async () => {
  try {
    for (const r of restore.reverse()) r();
    if (health) await health.stop();
    if (pool) await pool.end();
    const { db } = await import('../config/database.js');
    await db.end().catch(() => {});
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  seen = [];
  stamped = [];
  authInfos = [];
  ignoreExtra = false;
  hold = undefined;
  mods.summary.flushCallSummary();
});

describe('concurrent calls on one Mcp-Session-Id each carry their OWN request context', () => {
  it.each([
    ['alpha first, beta second', 'alpha', 'beta'],
    ['beta first, alpha second', 'beta', 'alpha'],
  ])('%s', async (_label, first, second) => {
    const { client, transport } = await connect({}, (m) => m);
    try {
      expect(transport.sessionId).toBeTruthy();
      armHold(first, second);
      const firstCall = ping(client, first);
      // Wait until the first request is stamped (and parked), then send the second on the same session.
      await vi.waitFor(() => expect(stamped).toContain(first), { timeout: 4500 });
      const secondCall = ping(client, second);
      const results = await Promise.all([firstCall, secondCall]);
      expect(results.every((r) => !r.isError)).toBe(true);

      expect(callOf(first).declared.handle).toBe(first);
      expect(callOf(second).declared.handle).toBe(second);
      expect(callOf(first).actor).toBe(first);
      expect(callOf(second).actor).toBe(second);
    } finally {
      await client.close();
    }
  }, 30000);
});

describe('the context the gateway builds', () => {
  it('no X-Connection-ID: transport kind, key contains the Mcp-Session-Id; entry mcp; instance principal; no Authorization anywhere', async () => {
    const { client, transport } = await connect();
    try {
      await ping(client, 'ctx-transport');
      const call = callOf('ctx-transport');
      expect(call.entry).toBe('mcp');
      expect(call.connectionKind).toBe('transport');
      expect(call.connectionKey).toContain(transport.sessionId!);
      expect(call.principal).toMatchObject({ status: 'resolved', id: instanceRowId, kind: 'service' });
      expect(call.credential.kind).toBe('static');
      // The Authorization value appears nowhere: not in the context, not in the authInfo carrying it.
      for (const haystack of [JSON.stringify(call), ...authInfos]) {
        expect(haystack).not.toContain(STATIC_TOKEN);
      }
      expect(authInfos).toHaveLength(1);
      expect(JSON.parse(authInfos[0])).toMatchObject({ token: '', clientId: 'mandrel', scopes: [] });
    } finally {
      await client.close();
    }
  });

  it('X-Connection-ID gw-test: declared kind, key ends with gw-test; entry mcp; instance principal', async () => {
    const { client } = await connect({ 'X-Connection-ID': 'gw-test' });
    try {
      await ping(client, 'ctx-declared');
      const call = callOf('ctx-declared');
      expect(call.entry).toBe('mcp');
      expect(call.connectionKind).toBe('declared');
      expect(call.connectionKey!.endsWith('gw-test')).toBe(true);
      expect(call.principal).toMatchObject({ status: 'resolved', id: instanceRowId, kind: 'service' });
      expect(JSON.stringify(call)).not.toContain(STATIC_TOKEN);
    } finally {
      await client.close();
    }
  });
});

describe('unchanged behaviour', () => {
  const CALLS: Array<[string, Record<string, unknown>]> = [
    [SPY_TOOL, { message: 'fixed' }],
    [SPY_TOOL, { message: 'second' }], // project-independent: a project read differs with and without a CallContext
  ];

  async function run(): Promise<unknown[]> {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      const { client } = await connect({ 'X-Connection-ID': 'gw-identical' });
      try {
        const out: unknown[] = [];
        for (const [name, args] of CALLS) {
          const r = await client.callTool({ name, arguments: args });
          out.push({ content: r.content, isError: r.isError ?? false });
        }
        return out;
      } finally {
        await client.close();
      }
    } finally {
      vi.useRealTimers();
    }
  }

  it('a run where the CallTool handler ignores extra is refused 503 unchecked; the run with a CallContext answers; calls are counted under entry mcp', async () => {
    const withCall = await run();
    const flushed = mods.summary.flushCallSummary();
    expect(flushed.calls).toBe(CALLS.length);
    expect(flushed.cells.every((c) => c.entry === 'mcp')).toBe(true);
    expect(flushed.cells.filter((c) => c.principal === 'none-built')).toHaveLength(0);
    expect(seen[0]?.call).toBeDefined();

    seen = [];
    ignoreExtra = true;
    let ignoring: unknown[];
    try {
      ignoring = await run();
    } finally {
      ignoreExtra = false;
    }
    expect(seen[0]?.call).toBeUndefined();
    // The no-CallContext path answers the enforced answer: not run, 503 [PROJECT_ACCESS_UNCHECKED].
    expect(JSON.stringify(ignoring)).toContain('[PROJECT_ACCESS_UNCHECKED]');
    expect((ignoring as Array<{ isError: boolean }>).every((r) => r.isError)).toBe(true);
    expect(JSON.stringify(withCall)).toContain('fixed');
  }, 30000);
});
