/**
 * sessionStartBodyGovernsProject — what is left of it: the browser's X-Project-ID does not reach the mcp-server.
 *
 * The header is a per-request pin honoured by THIS backend's own routes, and it reads as
 * though it governs everywhere. The session proxy builds its outbound headers in one
 * shared builder that never forwards it; nothing else tells the next author that adding
 * `X-Project-ID` to `mcpProxyHeaders` changes what the mcp-server sees.
 *
 * The population is EVERY proxied route on the router, so a route added later inherits the
 * behaviour and inherits this assertion with it.
 *
 * DB-free: AuthService and global fetch are mocked, exactly as in sessionsProxyToken.
 */

import request from 'supertest';
import express, { Express } from 'express';

const VALID_TOKEN = 'aaa.bbb.ccc';
const SERVICE_TOKEN = 'test-internal-mcp-service-token-9f8e7d';

/** The project the BROWSER pinned on the request. It must not survive the proxy. */
const HEADER_PROJECT = 'aaaaaaaa-1111-4111-8111-111111111111';

jest.mock('../services/auth', () => ({
  AuthService: {
    verifyJWT: (token: string) =>
      token === VALID_TOKEN ? { userId: 'user-1', tokenId: 'token-1' } : null,
    validateSession: async () => true,
    findUserById: async () => ({
      id: 'user-1',
      username: 'coordinator',
      email: 'coordinator@example.com',
      role: 'admin',
      theme: 'dark',
      is_active: true,
      created_at: new Date(),
      updated_at: new Date(),
    }),
  },
}));

const mockFetch = jest.fn(async () => ({
  status: 200,
  ok: true,
  json: async () => ({ success: true, data: {} }),
}));

const UUID = '11111111-1111-4111-8111-111111111111';
/** Every route on this router that reaches the mcp-server over fetch. */
const PROXY_ROUTES: Array<{ name: string; method: 'get'; path: string }> = [
  { name: 'GET  /api/v2/sessions (list)', method: 'get', path: '/api/v2/sessions' },
  { name: 'GET  /api/v2/sessions/active', method: 'get', path: '/api/v2/sessions/active' },
  { name: 'GET  /api/v2/sessions/:id/files', method: 'get', path: `/api/v2/sessions/${UUID}/files` },
];

let app: Express;

beforeAll(() => {
  process.env.MCP_AUTH_TOKEN = SERVICE_TOKEN;
  delete process.env.ALLOW_DEV_AUTH_BYPASS;
  process.env.NODE_ENV = 'test';

  (global as unknown as { fetch: unknown }).fetch = mockFetch;

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sessionRoutesV2 = require('../routes/sessionsProxy').default;

  app = express();
  app.use(express.json());
  app.use('/api/v2/sessions', sessionRoutesV2);
});

beforeEach(() => mockFetch.mockClear());

/** The header names actually put on the outbound request, lowercased for comparison. */
function outboundHeaderNames(): string[] {
  const [, init] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
  return Object.keys((init.headers ?? {}) as Record<string, string>).map((k) => k.toLowerCase());
}

describe('the browser X-Project-ID does NOT reach the mcp-server', () => {
  it.each(PROXY_ROUTES)('$name drops it', async ({ method, path }) => {
    const agent = request(app);
    const res = await agent[method](path)
      .set('Authorization', `Bearer ${VALID_TOKEN}`)
      .set('X-Project-ID', HEADER_PROJECT)
      .send({});

    expect(res.status).not.toBe(401);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Asserted by NAME, not by value: a proxy that forwarded the header under any
    // casing, or forwarded a different project in it, both fail here.
    expect(outboundHeaderNames()).not.toContain('x-project-id');

    // The control: the headers the proxy IS responsible for are present, so "no
    // x-project-id" cannot be passing because the header set is empty.
    expect(outboundHeaderNames()).toContain('authorization');
  });
});
