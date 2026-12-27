/**
 * MANDREL_TEST_MAX_WORKERS: the one worker-cap env every test runner
 * honours. Covers the shared pure helper and this package's vitest config. The frontend vitest config and
 * the backend jest config have their own sibling tests (same helper, same assertions).
 *
 * Run alone:  npx vitest run src/tests/testMaxWorkers.unit.test.ts
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const HELPER = path.resolve(__dirname, '../../../mandrel-command/shared/testMaxWorkers.cjs');
const { resolveMaxWorkers, TEST_MAX_WORKERS_ENV } = requireCjs(HELPER) as {
  resolveMaxWorkers: (env?: Record<string, string | undefined>) => number | undefined;
  TEST_MAX_WORKERS_ENV: string;
};
const CONFIG = path.resolve(__dirname, '../../vitest.config.ts');

describe('resolveMaxWorkers', () => {
  it('names the env var', () => {
    expect(TEST_MAX_WORKERS_ENV).toBe('MANDREL_TEST_MAX_WORKERS');
  });

  it('unset or empty -> undefined (runner default)', () => {
    expect(resolveMaxWorkers({})).toBeUndefined();
    expect(resolveMaxWorkers({ MANDREL_TEST_MAX_WORKERS: '' })).toBeUndefined();
  });

  it.each([['1', 1], ['3', 3], ['16', 16]])('%j -> %i', (raw, want) => {
    expect(resolveMaxWorkers({ MANDREL_TEST_MAX_WORKERS: raw })).toBe(want);
  });

  it.each(['0', '-1', 'abc', '2.5', '1e2', ' 3', '3 ', '+3', '03', '99999999999999999999'])(
    '%j -> throws naming MANDREL_TEST_MAX_WORKERS',
    (raw) => {
      expect(() => resolveMaxWorkers({ MANDREL_TEST_MAX_WORKERS: raw })).toThrow(/MANDREL_TEST_MAX_WORKERS/);
    },
  );
});

describe('mcp-server vitest config', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function load(): Promise<{ test: { maxWorkers?: number } }> {
    vi.resetModules();
    return (await import(/* @vite-ignore */ CONFIG)).default;
  }

  it('MANDREL_TEST_MAX_WORKERS=2 -> test.maxWorkers === 2', async () => {
    vi.stubEnv('MANDREL_TEST_MAX_WORKERS', '2');
    expect((await load()).test.maxWorkers).toBe(2);
  });

  it('unset -> test.maxWorkers is undefined (behaviour unchanged)', async () => {
    vi.stubEnv('MANDREL_TEST_MAX_WORKERS', undefined as unknown as string);
    delete process.env.MANDREL_TEST_MAX_WORKERS;
    expect((await load()).test.maxWorkers).toBeUndefined();
  });

  it('invalid value fails the config load', async () => {
    vi.stubEnv('MANDREL_TEST_MAX_WORKERS', '0');
    await expect(load()).rejects.toThrow(/MANDREL_TEST_MAX_WORKERS/);
  });
});

describe('config/testRunnerConfig.ts (the documented reader) stays in lockstep with the runner helper', () => {
  it.each([undefined, '', '1', '3', '0', '-1', 'abc', '2.5', '1e2', ' 3', '03', '99999999999999999999'])(
    'agrees on %j',
    async (raw) => {
      const { testMaxWorkers } = await import('../config/testRunnerConfig');
      const env = raw === undefined ? {} : { MANDREL_TEST_MAX_WORKERS: raw };
      let want: unknown;
      let wantErr: string | undefined;
      try { want = resolveMaxWorkers(env); } catch (e) { wantErr = (e as Error).message; }
      if (wantErr !== undefined) {
        expect(() => testMaxWorkers(env)).toThrow(wantErr);
      } else {
        expect(testMaxWorkers(env)).toBe(want);
      }
    },
  );
});
