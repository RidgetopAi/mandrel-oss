/**
 * The stdio transport builds ONE CallContext per process (W3.2 punch 8, shadow).
 *
 * Through the real `MandrelMcpServer.executeMcpTool` (private; reached by index) with the
 * route executor replaced by a capture and the principal resolver stubbed, so no database is
 * touched. MANDREL_ACTOR is stubbed with vi.stubEnv inside the test and restored in afterAll.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallContext } from '../identity/callContext.js';
import type { TransportRouteContext } from '../routes/index.js';
import { testCallContext } from './helpers/testCallContext.js';

const seen: Array<TransportRouteContext | undefined> = [];
const resolve = vi.fn();

vi.mock('../routes/index.js', async (importActual) => {
  const actual = await importActual<typeof import('../routes/index.js')>();
  return {
    ...actual,
    routeExecutor: vi.fn(async (_tool: string, _args: unknown, ctx?: TransportRouteContext) => {
      seen.push(ctx);
      return { content: [{ type: 'text', text: 'ok' }] };
    }),
  };
});
vi.mock('../identity/principalResolver.js', () => ({ getPrincipalResolver: () => ({ resolve }) }));

const INSTANCE = { status: 'resolved', id: '00000000-0000-4000-8000-0000000000aa', kind: 'service', handle: 'instance', role: 'service' } as const;

let server: { executeMcpTool(tool: string, args: unknown, ctx?: TransportRouteContext): Promise<unknown>; loggingProjectId: unknown };
let summary: typeof import('../identity/callSummary.js');

beforeAll(async () => {
  for (const [k, v] of Object.entries({
    DATABASE_NAME: 'unit_unused', DATABASE_USER: 'unit_unused', DATABASE_PASSWORD: 'unit_unused',
    DATABASE_HOST: 'localhost', AIDIS_SKIP_BACKGROUND: 'true', AIDIS_SKIP_STDIO: 'true',
  })) vi.stubEnv(k, v);
  vi.stubEnv('MANDREL_ACTOR', 'stdio-actor-stub');
  const { default: MandrelMcpServer } = await import('../server/MandrelMcpServer.js');
  summary = await import('../identity/callSummary.js');
  server = new MandrelMcpServer() as never;
  (server as unknown as { loggingProjectId: () => Promise<undefined> }).loggingProjectId = async () => undefined;
});

afterAll(() => {
  try {
    vi.unstubAllEnvs();
  } finally {
    vi.restoreAllMocks();
  }
});

beforeEach(() => {
  seen.length = 0;
  resolve.mockReset();
  resolve.mockResolvedValue(INSTANCE);
  summary.flushCallSummary();
});

describe('stdio CallContext', () => {
  it('is built once and reused: two calls carry the SAME object (entry stdio, credential stdio, handle = MANDREL_ACTOR)', async () => {
    await server.executeMcpTool('mandrel_ping', {});
    await server.executeMcpTool('mandrel_ping', {});
    expect(seen).toHaveLength(2);
    const [a, b] = [seen[0]!.call, seen[1]!.call];
    expect(a).toBeDefined();
    expect(b).toBe(a);
    expect(a!.entry).toBe('stdio');
    expect(a!.credential.kind).toBe('stdio');
    expect(a!.declared.handle).toBe('stdio-actor-stub');
    expect(a!.principal).toMatchObject({ status: 'resolved', id: INSTANCE.id });
    expect(resolve).toHaveBeenCalledTimes(1); // resolved ONCE for the process, not once per call
  });

  it('every call is counted even though the context is built once', async () => {
    await server.executeMcpTool('mandrel_ping', {});
    await server.executeMcpTool('mandrel_ping', {});
    const { calls, cells } = summary.flushCallSummary();
    expect(calls).toBe(2);
    expect(cells).toEqual([
      { entry: 'stdio', credential: 'stdio', principal: 'resolved', identified: true, explicitProject: false, effect: 'read', count: 2 },
    ]);
  });

  it('a context supplied by another transport keeps ITS call', async () => {
    const own = testCallContext({ entry: 'mcp' });
    const supplied: TransportRouteContext = {
      connectionId: 'c1', identified: true, declaredConnectionId: undefined, actor: undefined,
      projectBinding: undefined, loopId: undefined, tokenRole: undefined, tokenPrincipal: undefined,
      call: own,
    };
    await server.executeMcpTool('mandrel_ping', {}, supplied);
    expect(seen[0]!.call).toBe(own);
  });

  it('a supplied context whose call could not be built is refused (503) and nothing runs (formerly: ran with call undefined)', async () => {
    const supplied: TransportRouteContext = {
      connectionId: 'c1', identified: true, declaredConnectionId: undefined, actor: undefined,
      projectBinding: undefined, loopId: undefined, tokenRole: undefined, tokenPrincipal: undefined,
      call: undefined,
    };
    const result = (await server.executeMcpTool('mandrel_ping', {}, supplied)) as { isError?: boolean; transportStatus?: number };
    expect(seen).toHaveLength(0);
    expect(result).toMatchObject({ isError: true, transportStatus: 503 });
  });

  it('the type-check rejects a TransportRouteContext literal without the `call` key', () => {
    // @ts-expect-error — `call` is a REQUIRED key of TransportRouteContext (the value may be undefined)
    const missing: TransportRouteContext = {
      connectionId: 'c1', identified: true, declaredConnectionId: undefined, actor: undefined,
      projectBinding: undefined, loopId: undefined, tokenRole: undefined, tokenPrincipal: undefined,
    };
    expect('call' in missing).toBe(false);
    const built: CallContext | undefined = undefined;
    expect(built).toBeUndefined();
  });
});
