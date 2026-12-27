/**
 * A call whose CallContext cannot be built is REFUSED, not run (W3.4 / identity M4).
 *
 * The principal resolver is made to throw. Then, with the tool executor replaced by a spy
 * that records any handler reaching the router:
 *   - the flat route (POST /mcp/tools/context_search, through the real HealthServer app),
 *   - the REST route (POST /api/decisions/:id/answer, the same app),
 *   - the stdio path (MandrelMcpServer.executeMcpTool with no context),
 *   - a supplied transport context with `call: undefined` (the remote /mcp gateway shape)
 * each answer with text starting `[CALL_CONTEXT_UNAVAILABLE]`, the flat and REST ones with
 * HTTP 503, and the spy is never invoked. No database is touched: the resolver is the thing
 * that fails, and everything before it needs no rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressInfo } from 'node:net';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

const TOKEN = 'test-static-token-call-context-refusal';
const CODE = '[CALL_CONTEXT_UNAVAILABLE]';
const routed = vi.fn(async () => ({ content: [{ type: 'text', text: 'ran' }] }));

vi.mock('../routes/index.js', async (importActual) => {
  const actual = await importActual<typeof import('../routes/index.js')>();
  return { ...actual, routeExecutor: (...a: unknown[]) => (routed as (...x: unknown[]) => unknown)(...a) };
});

let baseUrl = '';
let health: { stop(): Promise<void>; start(): Promise<number>; address(): unknown };
let server: { executeMcpTool(tool: string, args: unknown, ctx?: unknown): Promise<any> };
let summary: typeof import('../identity/callSummary.js');
let resolver: typeof import('../identity/principalResolver.js');
const restore: Array<() => void> = [];

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  for (const [k, v] of Object.entries({
    DATABASE_NAME: 'unit_unused', DATABASE_USER: 'unit_unused', DATABASE_PASSWORD: 'unit_unused',
    DATABASE_HOST: 'localhost', AIDIS_SKIP_BACKGROUND: 'true', AIDIS_SKIP_STDIO: 'true',
    MCP_AUTH_TOKEN: TOKEN, MCP_BRIDGE_AUTH_ENABLED: 'true',
    MCP_ALLOWED_HOSTS: `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`,
    MANDREL_AIDIS_MCP_PORT: String(port),
  })) vi.stubEnv(k, v);
  summary = await import('../identity/callSummary.js');
  resolver = await import('../identity/principalResolver.js');
  const { default: MandrelMcpServer } = await import('../server/MandrelMcpServer.js');
  server = new MandrelMcpServer() as never;
  (server as unknown as { loggingProjectId: () => Promise<undefined> }).loggingProjectId = async () => undefined;
  const { HealthServer } = await import('../server/healthServer.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  health = new HealthServer(
    routed as never, // the flat route's OWN refusal is under test: the executor behind it is the spy
    new RemoteMcpTransport({ executeMcpTool: routed as never, getServerStatus: async () => ({ version: 'test' }) })
  ) as never;
  const started = await health.start();
  baseUrl = `http://127.0.0.1:${(health.address() as AddressInfo | null)?.port ?? started}`;
}, 120000);

afterAll(async () => {
  try {
    for (const r of restore.reverse()) r();
    if (health) await health.stop();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  routed.mockClear();
  summary.flushCallSummary();
  const spy = vi.spyOn(resolver, 'getPrincipalResolver').mockReturnValue({
    resolve: async () => { throw new Error('principal lookup exploded'); },
  });
  restore.push(() => spy.mockRestore());
});

const noneBuilt = (cells: ReturnType<typeof summary.flushCallSummary>['cells']): number =>
  cells.filter((c) => c.principal === 'none-built').reduce((n, c) => n + c.count, 0);

const post = (path: string, body: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });

describe('no buildable CallContext: refused 503, nothing runs, still counted', () => {
  it('flat: POST /mcp/tools/context_search', async () => {
    const res = await post('/mcp/tools/context_search', { arguments: { query: 'anything' } });
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.success).toBe(false);
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text.startsWith(CODE)).toBe(true);
    expect(routed).not.toHaveBeenCalled();
    expect(noneBuilt(summary.flushCallSummary().cells)).toBe(1);
  });

  it('REST: POST /api/decisions/:id/answer', async () => {
    const res = await post('/api/decisions/ab12cd34/answer', { option: 'a', projectId: '00000000-0000-4000-8000-000000000042' });
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(String(body.message).startsWith(CODE)).toBe(true);
    expect(routed).not.toHaveBeenCalled();
    expect(noneBuilt(summary.flushCallSummary().cells)).toBe(1);
  });

  it('stdio: executeMcpTool with no context', async () => {
    const result = await server.executeMcpTool('context_search', { query: 'anything' });
    expect(result.isError).toBe(true);
    expect(result.transportStatus).toBe(503);
    expect(result.content[0].text.startsWith(CODE)).toBe(true);
    expect(routed).not.toHaveBeenCalled();
    expect(noneBuilt(summary.flushCallSummary().cells)).toBe(1);
  });

  it('a transport context carrying `call: undefined` (remote gateway shape) is refused the same way', async () => {
    const result = await server.executeMcpTool('context_search', { query: 'x' }, {
      connectionId: 'c', identified: true, declaredConnectionId: 'c', actor: undefined, projectBinding: undefined,
      loopId: undefined, tokenRole: undefined, tokenPrincipal: undefined, call: undefined,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.startsWith(CODE)).toBe(true);
    expect(routed).not.toHaveBeenCalled();
  });
});
