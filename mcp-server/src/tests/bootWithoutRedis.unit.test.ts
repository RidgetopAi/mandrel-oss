/**
 * The server must boot with no Redis: nothing in mcp-server reads REDIS_URL / REDIS_HOST /
 * REDIS_PORT, so (a) the boot env check must not require them and (b) starting and stopping the
 * background services must never open a connection to a Redis endpoint.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenvSafe from 'dotenv-safe';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_EXAMPLE = path.resolve(here, '../../.env.example');
const REDIS_KEYS = ['REDIS_URL', 'REDIS_HOST', 'REDIS_PORT'] as const;

/** KEY=value pairs declared (uncommented) in an .env.example file. */
function declaredPairs(file: string): Array<[string, string]> {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.trim().startsWith('#') && l.includes('='))
    .map((l) => {
      const [k, ...v] = l.split('=');
      return [k.trim(), v.join('=').trim()] as [string, string];
    });
}

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  vi.resetModules();
  vi.doUnmock('../services/gitTracker.js');
});

describe('boot env check without Redis', () => {
  it('dotenv-safe load against .env.example does not throw with REDIS_* absent', () => {
    // Every other declared key is satisfied from the example's own values.
    for (const [k, v] of declaredPairs(ENV_EXAMPLE)) process.env[k] = process.env[k] ?? v;
    for (const k of REDIS_KEYS) delete process.env[k];

    // Same call, same options as src/config/database.ts.
    expect(() =>
      dotenvSafe.config({ example: ENV_EXAMPLE, allowEmptyValues: true, path: false as any })
    ).not.toThrow();
  });

  it('the example no longer declares any Redis key', () => {
    const keys = declaredPairs(ENV_EXAMPLE).map(([k]) => k);
    for (const k of REDIS_KEYS) expect(keys).not.toContain(k);
  });
});

describe('background services without Redis', () => {
  it('startAll/stopAll resolve and never connect to the configured Redis endpoint', async () => {
    let connections = 0;
    const server = net.createServer((sock) => {
      connections += 1;
      sock.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    delete process.env.AIDIS_SKIP_BACKGROUND;
    process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(port);

    // The other background services are stubbed; only the orchestrator is real.
    const noop = vi.fn();
    vi.resetModules();
    vi.doMock('../services/gitTracker.js', () => ({
      startGitTracking: vi.fn(async () => undefined),
      stopGitTracking: vi.fn(async () => undefined),
    }));
    vi.doMock('../services/sessionTimeout.js', () => ({ SessionTimeoutService: { start: noop, stop: noop } }));
    vi.doMock('../services/sessionFlush.js', () => ({ SessionFlushService: { start: noop, stop: noop } }));
    vi.doMock('../services/reembedWorker.js', () => ({ ReembedWorker: { start: noop, stop: noop } }));
    vi.doMock('../services/authSessionSweeper.js', () => ({ AuthSessionSweeper: { start: noop, stop: noop } }));
    vi.doMock('../services/authTokenSweeper.js', () => ({ AuthTokenSweeper: { start: noop, stop: noop } }));
    vi.doMock('../services/oauthClientSweeper.js', () => ({ OAuthClientSweeper: { start: noop, stop: noop } }));
    vi.doMock('../services/provenanceAlarm.js', () => ({ ProvenanceAlarmWorker: { start: noop, stop: noop } }));
    vi.doMock('../utils/monitoring.js', () => ({ startMonitoring: noop, stopMonitoring: noop }));

    try {
      const { BackgroundServices } = await import('../services/backgroundServices.js');
      const svc = new BackgroundServices();
      await expect(svc.startAll()).resolves.toBeUndefined();
      await expect(svc.stopAll()).resolves.toBeUndefined();
      // Give any stray async client time to attempt its connection before counting.
      await new Promise((r) => setTimeout(r, 500));
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const m of [
        'sessionTimeout', 'sessionFlush', 'reembedWorker', 'authSessionSweeper',
        'oauthClientSweeper', 'provenanceAlarm',
      ]) vi.doUnmock(`../services/${m}.js`);
      vi.doUnmock('../utils/monitoring.js');
    }
  });
});
