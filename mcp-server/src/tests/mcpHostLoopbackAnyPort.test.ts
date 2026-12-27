/**
 * an earlier task — the streamable /mcp Host check accepts loopback on ANY port.
 *
 * Drives RemoteMcpTransport.handlePost over real HTTP (no DB) and
 * asserts the status of a real `initialize`: 200 for an allowed Host, 403 for a rejected one.
 */
import http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { isHostAllowed } from '../config/mcpAllowedHostsConfig.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

type Transport = import('../server/remoteMcpTransport.js').RemoteMcpTransport;

let RemoteMcpTransportCtor: typeof import('../server/remoteMcpTransport.js').RemoteMcpTransport;

const TEST_ENV: Record<string, string> = {
  DATABASE_NAME: 'aidis_host_itest',
  DATABASE_USER: 'itest_user',
  DATABASE_PASSWORD: 'itest_pass',
  DATABASE_HOST: 'localhost',
  AIDIS_SKIP_DATABASE: 'true',
  AIDIS_SKIP_BACKGROUND: 'true',
  AIDIS_SKIP_STDIO: 'true',
};

beforeAll(async () => {
  for (const [k, v] of Object.entries(TEST_ENV)) vi.stubEnv(k, v);
  ({ RemoteMcpTransport: RemoteMcpTransportCtor } = await import('../server/remoteMcpTransport.js'));
});

afterAll(() => vi.unstubAllEnvs());

const deps = {
  executeMcpTool: (async () => ({ content: [] })) as never,
  getServerStatus: async () => ({ version: 'test' }),
} as never;

const INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'host-test', version: '1' } },
});

/**
 * Real HTTP: an Express app mounting the transport's handlePost, a genuine `initialize`
 * POST with a hand-set Host header (fetch forbids overriding Host, node:http allows it).
 * An allowed host reaches the SDK and answers 200; a disallowed one must answer 403.
 */
async function statusFor(t: Transport, host: string | undefined): Promise<number> {
  const app = express();
  app.use(express.json());
  app.post('/mcp', t.handlePost);
  const server: Server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const { port } = server.address() as AddressInfo;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (host !== undefined) headers.host = host;
    return await new Promise<number>((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers }, resp => {
        resp.resume();
        resp.on('end', () => resolve(resp.statusCode ?? 0));
      });
      rq.on('error', reject);
      rq.end(INIT_BODY);
    });
  } finally {
    await new Promise(r => server.close(r));
  }
}

const make = (allowed?: string): Transport => {
  if (allowed === undefined) vi.stubEnv('MCP_ALLOWED_HOSTS', '');
  else vi.stubEnv('MCP_ALLOWED_HOSTS', allowed);
  return new RemoteMcpTransportCtor(deps);
};

describe('MCP_ALLOWED_HOSTS unset', () => {
  it.each(['localhost:9999', '127.0.0.1:9999', '[::1]:9999', 'localhost', '127.0.0.1', 'localhost:8080'])( // reserved-port-ok: Host-header fixture, not a bound port
    'accepts loopback %s',
    async (host) => {
      expect(await statusFor(make(), host)).toBe(200);
    }
  );

  it.each(['evil.example', 'evil.example:8080', 'localhost.evil.example:8080', 'localhostevil:8080', // reserved-port-ok: Host-header fixture, not a bound port
    'localhost:notaport', 'localhost:99999', '127.0.0.1.evil.net:9999', '[::1]evil:9999'])(
    'rejects %j with 403',
    async (host) => {
      expect(await statusFor(make(), host)).toBe(403);
    }
  );

  // node:http fills in a Host when none is given, so the absent/empty cases are pinned on
  // the pure decision function instead.
  it('isHostAllowed rejects an absent or empty Host', () => {
    expect(isHostAllowed(undefined, [])).toBe(false);
    expect(isHostAllowed('', [])).toBe(false);
  });
});

describe('MCP_ALLOWED_HOSTS=mandrel.example.com', () => {
  it('accepts the configured host', async () => {
    expect(await statusFor(make('mandrel.example.com'), 'mandrel.example.com')).toBe(200);
  });
  it.each(['mandrel.example.com.evil.net', 'other.example.com', 'mandrel.example.com:9999'])(
    'rejects %s',
    async (host) => {
      expect(await statusFor(make('mandrel.example.com'), host)).toBe(403);
    }
  );
  it('still accepts loopback on any port', async () => {
    for (const h of ['localhost:9999', '127.0.0.1:9999', '[::1]:9999']) {
      expect(await statusFor(make('mandrel.example.com'), h)).toBe(200);
    }
  });
});
