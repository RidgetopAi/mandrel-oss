// @vitest-environment node
/**
 * MANDREL_TEST_MAX_WORKERS: this package's vitest config (vite.config.ts) honours the one
 * shared worker-cap env. Helper semantics are pinned in mcp-server/src/tests/testMaxWorkers.unit.test.ts.
 */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const CONFIG = path.resolve(__dirname, '../../vite.config.ts');

type Cfg = { test: { maxWorkers?: number; minWorkers?: number } };

async function load(): Promise<Cfg> {
  vi.resetModules();
  const mod = (await import(/* @vite-ignore */ CONFIG)) as {
    default: (env: { mode: string; command: string }) => Cfg;
  };
  return mod.default({ mode: 'test', command: 'serve' });
}

describe('frontend vitest config worker cap', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('MANDREL_TEST_MAX_WORKERS=2 -> test.maxWorkers === 2', async () => {
    vi.stubEnv('MANDREL_TEST_MAX_WORKERS', '2');
    expect((await load()).test.maxWorkers).toBe(2);
    expect((await load()).test.minWorkers).toBe(2); // min <= max, else tinypool rejects the pool
  });

  it('unset -> undefined', async () => {
    delete process.env.MANDREL_TEST_MAX_WORKERS;
    expect((await load()).test.maxWorkers).toBeUndefined();
  });

  it('invalid value fails the config load', async () => {
    vi.stubEnv('MANDREL_TEST_MAX_WORKERS', 'abc');
    await expect(load()).rejects.toThrow(/MANDREL_TEST_MAX_WORKERS/);
  });
});
