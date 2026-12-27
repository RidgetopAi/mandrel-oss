/**
 * Per-request correlation id.
 *
 * Real HealthServer express app + real RemoteMcpTransport + a STUB executor that logs through
 * the real logger and HOLDS every call in flight until two are concurrently running. Proves,
 * on the flat per-tool route AND the streamable /mcp tools/call route:
 *   - overlapping requests never stamp each other's id (and the two ids differ);
 *   - the response header X-Correlation-ID equals the correlationId of every line logged during
 *     that request; valid inbound ids are adopted, newline/over-long ones are replaced and
 *     appear on no line;
 *   - a line written outside a request carries no stale id; generate() no longer moves the
 *     ambient id;
 *   - MANDREL_LOG_FORMAT=json → every console line JSON.parse()s with timestamp/level/message/
 *     correlationId; text keeps today's shape; the file sink stays compact JSON either way.
 * The assertions do not depend on MANDREL_LOG_FORMAT in the invoking environment: each test
 * pins it with vi.stubEnv.
 */
const TEST_ENV: Record<string, string> = {
  DATABASE_NAME: process.env.DATABASE_NAME || 'aidis_corrid_itest',
  DATABASE_USER: process.env.DATABASE_USER || 'itest_user',
  DATABASE_PASSWORD: process.env.DATABASE_PASSWORD || 'itest_pass',
  DATABASE_HOST: process.env.DATABASE_HOST || 'localhost',
  AIDIS_SKIP_DATABASE: process.env.AIDIS_SKIP_DATABASE || 'true',
  AIDIS_SKIP_BACKGROUND: process.env.AIDIS_SKIP_BACKGROUND || 'true',
  AIDIS_SKIP_STDIO: process.env.AIDIS_SKIP_STDIO || 'true',
};

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { AddressInfo } from 'node:net';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';
import { logger, CorrelationIdManager, Logger } from '../utils/logger.js';
import { currentLogFormat } from '../config/logFormatConfig.js';
import { isAcceptableCorrelationId } from '../config/correlationIdConfig.js';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

type HealthServer = import('../server/healthServer.js').HealthServer;
const TEST_TOKEN = 'test-token-corrid-do-not-use-in-prod';
const AUTH = { Authorization: `Bearer ${TEST_TOKEN}` };
const MCP_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

/** Hold each executor call until `expected` are in flight at once, then release them all. */
let inFlight = 0;
let expected = 2;
let release: () => void = () => {};
let gate: Promise<void> = Promise.resolve();
let maxConcurrent = 0;
function armGate(n: number): void {
  inFlight = 0;
  maxConcurrent = 0;
  expected = n;
  gate = new Promise<void>((r) => (release = r));
}

const stubExecutor = async (toolName: string, args: any) => {
  const tag = String(args?.tag ?? 'none');
  logger.info(`stub-start ${tag}`);
  inFlight++;
  maxConcurrent = Math.max(maxConcurrent, inFlight);
  if (inFlight >= expected) release();
  await gate;
  await new Promise((r) => setTimeout(r, 5));
  CorrelationIdManager.generate(); // must NOT move the ambient id
  logger.info(`stub-end ${tag}`);
  return { content: [{ type: 'text', text: `stub:${toolName}` }], structuredContent: { ok: true } };
};

let health: HealthServer;
let baseUrl: string;

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  for (const [k, v] of Object.entries(TEST_ENV)) vi.stubEnv(k, v);
  vi.stubEnv('MCP_AUTH_TOKEN', TEST_TOKEN);
  vi.stubEnv('MCP_BRIDGE_AUTH_ENABLED', 'true');
  vi.stubEnv('MCP_ALLOWED_HOSTS', `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`);
  vi.stubEnv('MANDREL_AIDIS_MCP_PORT', String(port));
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');
  health = new HealthServer(
    stubExecutor as any,
    new RemoteMcpTransport({ executeMcpTool: stubExecutor as any, getServerStatus: async () => ({ version: 'test' }) }),
  );
  const started = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? started}`;
});

afterAll(async () => {
  try {
    if (health) await health.stop();
  } finally {
    vi.unstubAllEnvs();
  }
});

/** Every console line written so far (json mode), parsed. */
function consoleLines(): string[] {
  const out: string[] = [];
  for (const m of ['log', 'warn', 'error'] as const) {
    for (const call of (console[m] as any).mock.calls) if (typeof call[0] === 'string') out.push(call[0]);
  }
  return out;
}
function parsedStubLines(tag: string): any[] {
  return consoleLines()
    .filter((l) => l.startsWith('{') && l.includes(`stub-`) && l.includes(tag))
    .map((l) => JSON.parse(l));
}

async function initMcp(): Promise<string> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...AUTH },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'corrid', version: '1' } },
    }),
  });
  const sid = res.headers.get('mcp-session-id');
  await res.text();
  expect(sid).toBeTruthy();
  await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...AUTH, 'Mcp-Session-Id': sid! },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  }).then((r) => r.text());
  return sid!;
}

type Fire = (tag: string, inbound?: Record<string, string>) => Promise<Response>;
async function makeFlat(): Promise<Fire> {
  return (tag, inbound = {}) =>
    fetch(`${baseUrl}/mcp/tools/mandrel_ping`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...AUTH, ...inbound },
      body: JSON.stringify({ arguments: { tag } }),
    });
}
async function makeStreamable(): Promise<Fire> {
  const sid = await initMcp();
  let id = 10;
  return (tag, inbound = {}) =>
    fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...AUTH, 'Mcp-Session-Id': sid, ...inbound },
      body: JSON.stringify({
        jsonrpc: '2.0', id: id++, method: 'tools/call',
        params: { name: 'mandrel_ping', arguments: { tag } },
      }),
    });
}

describe.each([
  ['flat per-tool route', makeFlat],
  ['streamable MCP route', makeStreamable],
])('correlation id on the %s', (_name, make) => {
  it('overlapping requests: each response id equals the id on every line of its own request, and never the other', async () => {
    vi.stubEnv('MANDREL_LOG_FORMAT', 'json');
    const fire = await make();
    const suffix = Math.random().toString(36).slice(2, 8);
    const [ta, tb] = [`A${suffix}`, `B${suffix}`];
    armGate(2);
    const [ra, rb] = await Promise.all([fire(ta), fire(tb)]);
    await Promise.all([ra.text(), rb.text()]);
    expect(maxConcurrent).toBe(2); // both were genuinely in flight at once
    const ida = ra.headers.get('x-correlation-id');
    const idb = rb.headers.get('x-correlation-id');
    expect(ida).toBeTruthy();
    expect(idb).toBeTruthy();
    expect(ida).not.toBe(idb);
    const la = parsedStubLines(ta);
    const lb = parsedStubLines(tb);
    expect(la.length).toBe(2);
    expect(lb.length).toBe(2);
    for (const l of la) expect(l.correlationId).toBe(ida);
    for (const l of lb) expect(l.correlationId).toBe(idb);
  });

  it('adopts a valid inbound id; replaces newline / over-long / illegal ones, which appear on no line', async () => {
    vi.stubEnv('MANDREL_LOG_FORMAT', 'json');
    const fire = await make();
    const good = `client.id_1-${Math.random().toString(36).slice(2, 8)}`;
    armGate(1);
    const r1 = await fire(`good${good}`, { 'X-Correlation-ID': good });
    await r1.text();
    expect(r1.headers.get('x-correlation-id')).toBe(good);
    for (const l of parsedStubLines(`good${good}`)) expect(l.correlationId).toBe(good);

    const tooLong = 'a'.repeat(65);
    const max = 'b'.repeat(64);
    armGate(1);
    const r2 = await fire('long', { 'X-Correlation-ID': tooLong });
    await r2.text();
    const gen = r2.headers.get('x-correlation-id')!;
    expect(gen).not.toBe(tooLong);
    expect(isAcceptableCorrelationId(gen)).toBe(true);
    armGate(1);
    const r3 = await fire('max', { 'X-Correlation-ID': max });
    await r3.text();
    expect(r3.headers.get('x-correlation-id')).toBe(max);
    expect(consoleLines().some((l) => l.includes(tooLong))).toBe(false);
    for (const l of parsedStubLines('long')) expect(l.correlationId).toBe(gen);
  });

  it('is present on every response, including an auth failure (the middleware runs before auth)', async () => {
    const res = await fetch(`${baseUrl}/mcp/tools/mandrel_ping`, { method: 'POST', headers: MCP_HEADERS, body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('x-correlation-id')).toBeTruthy();
  });
});

describe('inbound validation (unit)', () => {
  it.each([
    ['abc', true],
    ['A.b_c-9', true],
    ['a'.repeat(64), true],
    ['a'.repeat(65), false],
    ['', false],
    ['bad\nid', false],
    ['bad\r\nSet-Cookie: x=1', false],
    ['has space', false],
    ['ünï', false],
  ])('%j → %s', (v, ok) => {
    expect(isAcceptableCorrelationId(v)).toBe(ok);
  });
});

describe('ambient id lifetime', () => {
  it('a line outside any request carries no id, even right after a request completed', async () => {
    vi.stubEnv('MANDREL_LOG_FORMAT', 'json');
    armGate(1);
    const res = await fetch(`${baseUrl}/mcp/tools/mandrel_ping`, {
      method: 'POST', headers: { ...MCP_HEADERS, ...AUTH }, body: JSON.stringify({ arguments: { tag: 'done' } }),
    });
    await res.text();
    const id = res.headers.get('x-correlation-id')!;
    logger.info('background-after-request');
    const bg = consoleLines().filter((l) => l.includes('background-after-request')).map((l) => JSON.parse(l));
    expect(bg.length).toBe(1);
    expect(bg[0].correlationId).toBeUndefined();
    expect(JSON.stringify(bg[0])).not.toContain(id);
  });

  it('CorrelationIdManager.generate() does not move the ambient id', async () => {
    const { runWithCorrelationId } = await import('../utils/logger.js');
    runWithCorrelationId('fixed-id', () => {
      const minted = CorrelationIdManager.generate();
      expect(minted).not.toBe('fixed-id');
      expect(CorrelationIdManager.get()).toBe('fixed-id');
      expect(CorrelationIdManager.current()).toBe('fixed-id');
    });
    expect(CorrelationIdManager.current()).toBeUndefined();
  });
});

describe('MANDREL_LOG_FORMAT', () => {
  it('currentLogFormat: json|text, anything else → text', () => {
    const cases: Array<[string | undefined, string]> = [['json', 'json'], [' JSON ', 'json'], ['text', 'text'], [undefined, 'text'], ['xml', 'text']];
    for (const [raw, want] of cases) {
      if (raw === undefined) vi.stubEnv('MANDREL_LOG_FORMAT', '');
      else vi.stubEnv('MANDREL_LOG_FORMAT', raw);
      expect(currentLogFormat()).toBe(want);
    }
  });

  it('json: every console line written during a request parses and carries timestamp/level/message/correlationId', async () => {
    vi.stubEnv('MANDREL_LOG_FORMAT', 'json');
    const fire = await makeFlat();
    const tag = `jsonmode${Math.random().toString(36).slice(2, 8)}`;
    armGate(1);
    const res = await fire(tag);
    await res.text();
    const lines = parsedStubLines(tag);
    expect(lines.length).toBe(2);
    for (const l of lines) {
      expect(typeof l.timestamp).toBe('string');
      expect(l.level).toBe('info');
      expect(typeof l.message).toBe('string');
      expect(l.correlationId).toBe(res.headers.get('x-correlation-id'));
    }
  });

  it.each(['text', undefined])('MANDREL_LOG_FORMAT=%s: console line keeps the text shape', async (fmt) => {
    if (fmt === undefined) vi.stubEnv('MANDREL_LOG_FORMAT', '');
    else vi.stubEnv('MANDREL_LOG_FORMAT', fmt);
    const { runWithCorrelationId } = await import('../utils/logger.js');
    const id = '12345678-aaaa-bbbb-cccc-dddddddddddd';
    runWithCorrelationId(id, () => logger.warn('shape-probe', { component: 'CMP', operation: 'op' }));
    const line = (console.warn as any).mock.calls.map((c: any[]) => c[0]).find((l: string) => l.includes('shape-probe'));
    expect(line).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z WARN {2}\[12345678\] CMP::op - shape-probe$/);
  });

  it('the file sink stays compact JSON.stringify in both modes', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    for (const fmt of ['json', 'text']) {
      vi.stubEnv('MANDREL_LOG_FORMAT', fmt);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corrid-sink-'));
      const l = new Logger({ logDir: dir, enableFile: true, enableConsole: true, level: 'info' });
      const { runWithCorrelationId } = await import('../utils/logger.js');
      runWithCorrelationId('sink-id', () => l.error('sink-probe', new Error('boom')));
      const raw = fs.readFileSync(path.join(dir, 'aidis-mcp.log'), 'utf8');
      const parsed = JSON.parse(raw.trim());
      expect(raw).toBe(JSON.stringify(parsed) + '\n');
      expect(raw).toContain('"level":"error"');
      expect(parsed.correlationId).toBe('sink-id');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
