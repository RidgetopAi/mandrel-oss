'use strict';
/**
 * THE ONE worker-database resolver for parallel test runs (W3.8a).
 *
 * A punch lane / walk may provision up to WORKER_SLOT_COUNT throwaway databases, one per test worker,
 * and name them in DATABASE_NAME_SCRATCH_W1 .. _W4 (registered as `workerRoles` in
 * scripts/config/scratch-db-roles.json). This pure function turns the environment into a plan:
 *
 *   { mode: 'serial' }                              fewer than 2 usable databases (run the one run DB)
 *   { mode: 'parallel', databases: ['a', 'b', ...] }  2+ usable databases, in W1..Wn order
 *
 * Rules:
 *   - Keys are counted CONTIGUOUSLY from W1; an unset or empty-string value is "unset".
 *   - The count is capped by resolveMaxWorkers(env) (MANDREL_TEST_MAX_WORKERS) when that is set.
 *   - A GAP (a later key set while an earlier one is not, e.g. W1 + W3) THROWS naming the missing key —
 *     a typo'd slot that quietly meant "fewer workers" would hide a mis-provisioned lane.
 *   - Nothing consumes this yet (W3.8b/c wire it in).
 *
 * Plain CommonJS on purpose, like testMaxWorkers.cjs: runner configs `require` it and no package may
 * import another's source. Each key is read as a LITERAL property (env.DATABASE_NAME_SCRATCH_W1) so the
 * scratchDbRoles contract test (and a grep) can find every read.
 */
const { resolveMaxWorkers } = require('./testMaxWorkers.cjs');

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ mode: 'serial' } | { mode: 'parallel', databases: string[] }}
 */
function resolveWorkerDatabases(env = process.env) {
  const slots = [
    { key: 'DATABASE_NAME_SCRATCH_W1', value: env.DATABASE_NAME_SCRATCH_W1 },
    { key: 'DATABASE_NAME_SCRATCH_W2', value: env.DATABASE_NAME_SCRATCH_W2 },
    { key: 'DATABASE_NAME_SCRATCH_W3', value: env.DATABASE_NAME_SCRATCH_W3 },
    { key: 'DATABASE_NAME_SCRATCH_W4', value: env.DATABASE_NAME_SCRATCH_W4 },
  ];
  const isSet = (s) => s.value !== undefined && s.value !== '';

  let contiguous = 0;
  while (contiguous < slots.length && isSet(slots[contiguous])) contiguous += 1;

  // Any set key beyond the first unset one is a gap.
  for (let i = contiguous + 1; i < slots.length; i += 1) {
    if (isSet(slots[i])) {
      throw new Error(
        `${slots[i].key} is set but ${slots[contiguous].key} is not: worker databases must be contiguous from ` +
          `DATABASE_NAME_SCRATCH_W1. Set ${slots[contiguous].key} or unset ${slots[i].key}.`,
      );
    }
  }

  const cap = resolveMaxWorkers(env);
  const count = cap === undefined ? contiguous : Math.min(contiguous, cap);
  if (count < 2) return { mode: 'serial' };
  return { mode: 'parallel', databases: slots.slice(0, count).map((s) => s.value) };
}

module.exports = { WORKER_SLOT_COUNT: 4, resolveWorkerDatabases };
