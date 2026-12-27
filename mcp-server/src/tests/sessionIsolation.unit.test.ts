import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { principalCtx } from './helpers/principalCtx.js';

// Env is stubbed in beforeAll (NOT at module scope) and restored in afterAll — same class
// of fix as betterAuthOAuth.integration.test.ts. process.env is shared by
// every file in the run (vitest.config pins the suite to ONE fork), so a module-scope write
// leaks into every file that runs afterwards. `AIDIS_SKIP_DATABASE='true'` was the live
// hazard here: unconditional at module scope with no cleanup, it could leak into a later
// DB-BACKED file and silently make it skip the database it is supposed to be testing.
// Every module that reads these is imported DYNAMICALLY inside the `it` blocks below, so
// stubbing in beforeAll still lands before any module-eval read.
const TEST_ENV: Record<string, string> = {
  DATABASE_NAME: process.env.DATABASE_NAME || 'aidis_isolation_test',
  DATABASE_USER: process.env.DATABASE_USER || 'test_user',
  DATABASE_PASSWORD: process.env.DATABASE_PASSWORD || 'test_pass',
  DATABASE_HOST: process.env.DATABASE_HOST || 'localhost',
  AIDIS_SKIP_DATABASE: 'true',
  AIDIS_SKIP_BACKGROUND: 'true',
  AIDIS_SKIP_STDIO: 'true',
};

beforeAll(() => {
  for (const [key, value] of Object.entries(TEST_ENV)) vi.stubEnv(key, value);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

const mocks = vi.hoisted(() => ({
  projectHandler: {
    getCurrentProjectId: vi.fn(),
    getCurrentProject: vi.fn(),
    listProjects: vi.fn(),
    createProject: vi.fn(),
    getProject: vi.fn(),
    resolveProject: vi.fn(),
  },
  switchProjectWithValidation: vi.fn(),
  contextHandler: {
    storeContext: vi.fn(),
  },
  sessionTracking: {
    trackContextStored: vi.fn(),
  },
}));

vi.mock('../handlers/project.js', () => ({
  projectHandler: mocks.projectHandler,
}));

// Binding resolution looks projects up through the lookup service; keep the test's resolver seam.
vi.mock('../services/projectLookup.js', async (orig) => ({
  ...(await orig<typeof import('../services/projectLookup.js')>()),
  resolveProject: (...a: unknown[]) => (mocks.projectHandler.resolveProject as (...x: unknown[]) => unknown)(...a),
}));

vi.mock('../services/projectSwitchValidator.js', () => ({
  switchProjectWithValidation: mocks.switchProjectWithValidation,
}));

vi.mock('../handlers/context.js', () => ({
  contextHandler: mocks.contextHandler,
}));

vi.mock('../api/middleware/sessionTracking.js', () => ({
  SessionTrackingMiddleware: mocks.sessionTracking,
}));

describe('connection-scoped project isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes X-Connection-ID from the HTTP bridge into MCP tool execution context', async () => {
    const { HealthServer } = await import('../server/healthServer.js');
    const executor = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const healthServer = new HealthServer(executor);

    const req = {
      params: { toolName: 'project_current' },
      body: { arguments: {} },
      header: (name: string) => (name === 'X-Connection-ID' ? 'client-a' : undefined),
    };
    const res: any = {
      status: vi.fn(() => res),
      json: vi.fn(),
    };

    await (healthServer as any).handleMcpToolExpress(req, res);

    // the transport now also states WHETHER the caller presented an identity.
    // A present X-Connection-ID is one, so this call is `identified: true`.
    // and WHAT it declared — the id session keying (mode 'connection') reads.
    // W3.2 punch 8: the context also carries `call` (a CallContext, or undefined when none was
    // built), which this suite does not pin; the identity fields it pins are unchanged.
    expect(executor).toHaveBeenCalledWith('project_current', {}, expect.objectContaining({
      connectionId: 'client-a',
      identified: true,
      declaredConnectionId: 'client-a',
    }));
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      result: { content: [{ type: 'text', text: 'ok' }] },
    });
  });

  /**
   * A header-less caller's connectionId stays undefined end to end; the transport says
   * `identified: false` alongside it, and the call is keyed by its own principal downstream.
   */
  it('leaves connectionId undefined when the connection header is absent, and SAYS SO', async () => {
    const { HealthServer } = await import('../server/healthServer.js');
    const executor = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const healthServer = new HealthServer(executor);

    const req = {
      params: { toolName: 'project_current' },
      body: { arguments: {} },
      header: () => undefined,
    };
    const res: any = {
      status: vi.fn(() => res),
      json: vi.fn(),
    };

    await (healthServer as any).handleMcpToolExpress(req, res);

    expect(executor).toHaveBeenCalledWith('project_current', {}, expect.objectContaining({
      identified: false,
    }));
    expect(executor.mock.calls[0][2].connectionId).toBeUndefined();
    // nothing is substituted for a connection id the caller did not declare.
    expect(executor.mock.calls[0][2].declaredConnectionId).toBeUndefined();
  });

  /**
   * SUBJECT: connection isolation — two connections switching projects must NOT share state,
   * i.e. each switch is routed with its OWN connectionId. That is what this asserts.
   *
   * The project IDENTIFIER form changed under routeExecutor now canonicalises
   * an explicit project argument name→UUID at the choke point before dispatch, so the handler
   * receives the resolved id rather than the raw name. `projectHandler.resolveProject` is
   * therefore stubbed to resolve these fixture names (previously it returned undefined, which
   * only went unnoticed because nothing consulted it on this path). The isolation assertion —
   * one switch per connection, correct connectionId, in order — is unchanged and is still the
   * thing that goes RED if connection scoping regresses.
   */
  it('routes project switches through separate session IDs per connection', async () => {
    const { routeExecutor } = await import('../routes/index.js');
    const RESOLVED: Record<string, string> = {
      'mandrel-stab': '11111111-1111-4111-8111-111111111111',
      'second-project': '22222222-2222-4222-8222-222222222222',
    };
    mocks.projectHandler.resolveProject.mockImplementation(async (identifier: string) => {
      const id = RESOLVED[identifier];
      return id ? { id, name: identifier } : null;
    });
    mocks.switchProjectWithValidation.mockImplementation(async (project: string) => ({
      id: `${project}-id`,
      name: project,
      description: null,
      status: 'active',
      contextCount: 0,
      updatedAt: new Date('2026-05-11T00:00:00.000Z'),
    }));

    await routeExecutor('project_switch', { project: 'mandrel-stab' }, principalCtx('client-a'));
    await routeExecutor('project_switch', { project: 'second-project' }, principalCtx('client-b'));

    expect(mocks.switchProjectWithValidation).toHaveBeenNthCalledWith(
      1, RESOLVED['mandrel-stab'], 'client-a'
    );
    expect(mocks.switchProjectWithValidation).toHaveBeenNthCalledWith(
      2, RESOLVED['second-project'], 'client-b'
    );
  });
});
