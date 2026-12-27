/**
 * testRunnerConfig — the documented face of MANDREL_TEST_MAX_WORKERS.
 *
 * The server never reads this at runtime. The setting is consumed by the three TEST-RUNNER configs
 * (mcp-server/vitest.config.ts, mandrel-command/frontend/vite.config.ts, mandrel-command/backend/jest.config.js)
 * through the shared helper mandrel-command/shared/testMaxWorkers.cjs, which none of them can import from
 * here (this package's tsc rootDir is src/). This module exists so the setting shows up in the generated
 * settings reference (`npm run docs:config`) and so a parity test can hold this STRICT reader and the
 * runner helper to identical behaviour on every input.
 *
 * Unlike the tolerant readers elsewhere in src/config, an invalid value THROWS (naming the variable): a
 * silently-ignored cap would mean "every core", the exact collision the variable exists to prevent.
 */

/** Read a positive-integer env var; unset/empty -> undefined, anything else invalid -> throws. */
function envPositiveInt(name: string, env: Record<string, string | undefined>): number | undefined {
  const raw = env[name]; // env-read: via-callers
  if (raw === undefined || raw === '') return undefined;
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${name} must be a positive integer (e.g. 2), got ${JSON.stringify(raw)}. Unset it to use the test runner default.`);
  }
  return Number(raw);
}

/**
 * Cap on test workers (vitest `maxWorkers` / jest `maxWorkers`) for ONE job, so concurrent jobs share the
 * machine's cores instead of each assuming all of them. Unset = the runner default (all cores).
 */
export function testMaxWorkers(env: Record<string, string | undefined> = process.env): number | undefined { // env-read: MANDREL_TEST_MAX_WORKERS
  return envPositiveInt('MANDREL_TEST_MAX_WORKERS', env);
}
