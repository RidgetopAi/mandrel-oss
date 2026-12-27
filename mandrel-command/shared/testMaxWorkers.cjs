'use strict';
/**
 * THE ONE worker-cap reader for every test runner in this repo.
 *
 * Why: each heavy job (a critic walk's test runs, the merge actor's static gate, a full gate) let its
 * runner fan out to every core, so three concurrent jobs each assumed all 8 and collided (load avg
 * 9-13, test timeouts). The orchestrator sets MANDREL_TEST_MAX_WORKERS per job kind; the three runner
 * configs (mcp-server vitest, mandrel-command/frontend vitest, mandrel-command/backend jest) all
 * resolve it through THIS function so they cannot drift.
 *
 * Plain CommonJS on purpose: jest.config.js `require`s it and the two ESM/TS vitest configs import it,
 * and none of the three packages can import another's source.
 *
 * Contract:
 *   unset / empty string -> undefined  (leave the runner default exactly as it was)
 *   '3'                  -> 3
 *   anything else that is not a positive base-10 integer ('0', '-1', 'abc', '2.5', '1e2', ' 3 ') -> THROWS
 *   naming MANDREL_TEST_MAX_WORKERS. It never silently falls back: a typo'd cap that quietly meant
 *   "all cores" is exactly the bug this variable exists to prevent.
 */
const TEST_MAX_WORKERS_ENV = 'MANDREL_TEST_MAX_WORKERS';

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {number | undefined}
 */
function resolveMaxWorkers(env = process.env) {
  const raw = env[TEST_MAX_WORKERS_ENV];
  if (raw === undefined || raw === '') return undefined;
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(
      `${TEST_MAX_WORKERS_ENV} must be a positive integer (e.g. 2), got ${JSON.stringify(raw)}. ` +
        'Unset it to use the test runner default.',
    );
  }
  return Number(raw);
}

module.exports = { TEST_MAX_WORKERS_ENV, resolveMaxWorkers };
