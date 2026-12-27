import path from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';

// Once-per-run global setup (vitest calls it once per run, never per test file). The used-database guard
// itself is the ONE shared module below, shared with the backend jest run; this entry only hands it this
// package's `pg` Client. It does nothing unless MANDREL_TEST_REQUIRE_FRESH_DB=1.
const requireCjs = createRequire(import.meta.url);
const guard = requireCjs(path.resolve(__dirname, '../mandrel-command/shared/testDbFreshGuard.cjs')) as {
  enforce: (args: { Client: typeof pg.Client }) => Promise<unknown>;
};

export default async function setup(): Promise<void> {
  await guard.enforce({ Client: pg.Client });
}
