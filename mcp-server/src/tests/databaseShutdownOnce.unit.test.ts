/**
 * config/database.ts must not own process signal handling: graceful shutdown
 * (server/MandrelMcpServer.ts) is the one path that closes the pool, exactly once.
 * DB-free: a pg Pool opens no connection until it is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Sig = 'SIGINT' | 'SIGTERM';
type Listener = (...args: unknown[]) => unknown;

async function importFresh() {
  vi.resetModules();
  return import('../config/database.js');
}

describe('config/database.ts shutdown ownership', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_NAME', 'mandrel_shutdown_unit');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('evaluating the module adds no SIGINT and no SIGTERM listener', async () => {
    const before = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') };
    await importFresh();
    for (const sig of ['SIGINT', 'SIGTERM'] as Sig[]) {
      const added = process.listeners(sig).filter((l) => !before[sig].includes(l));
      expect(added, `${sig} listeners added by import`).toHaveLength(0);
    }
  });

  for (const sig of ['SIGINT', 'SIGTERM'] as Sig[]) {
    it(`${sig} delivered to the import's listeners, then closeDatabase once, ends the pool exactly once`, async () => {
      const before = process.listeners(sig);
      const mod = await importFresh();
      const endSpy = vi.spyOn(mod.db, 'end').mockResolvedValue(undefined);
      const added = process.listeners(sig).filter((l) => !before.includes(l)) as Listener[];
      try {
        for (const l of added) await l(sig);
        await mod.closeDatabase();
        expect(endSpy).toHaveBeenCalledTimes(1);
      } finally {
        for (const l of added) process.removeListener(sig, l);
      }
    });
  }
});
