'use strict';
/**
 * THE ONE used-database guard shared by the mcp-server vitest run and the backend jest run.
 *
 * WHY. A suite run on a database an earlier run has used can pass on rows the earlier run left behind
 * (measured: four mcp-server files failed on a fresh database with a scope refusal, and a second full run
 * on the same database was all green). A re-run is exactly what a worker or critic naturally does, and
 * nothing said the second pass measured less than the first. This guard makes the second pass REFUSE.
 *
 * CONTRACT. Enabled only when MANDREL_TEST_REQUIRE_FRESH_DB is exactly `1`. Otherwise it does nothing
 * and writes nothing (a developer's repeated local runs are unaffected).
 *   - marker table absent  -> the marker is created with the time and the run proceeds
 *   - marker table present -> prints `TEST-DB-USED db=<name> first-run=<time>`; the run ends with exit 2
 *                             before any test file runs
 *   - any query error      -> prints a could-not-measure line; exit 2 (never proceed)
 * The repository's test-database reset script removes the marker with everything else the role owns.
 *
 * ONCE PER RUN. Each runner reaches this through its own global-setup entry, which both runners call
 * once per run (never per test file): mcp-server/vitest.globalSetup.ts and
 * mandrel-command/backend/jest.globalSetup.js. Those entries only supply the `pg` Client, because this
 * file lives outside every package and cannot resolve a package's dependencies itself.
 *
 * TOP-LEVEL RUNS ONLY. The guard is a once-per-TOP-LEVEL-run check. When the verdict is `proceed` it REMOVES
 * the requirement flag from the environment object it was handed (process.env by default). Both runners
 * build their worker environment from process.env after global setup returns (vitest inside executeTests,
 * jest in the parent before it starts workers), so every test worker and every child process a test spawns
 * from its own environment (e.g. a nested vitest run) inherits no requirement and skips, instead of finding
 * the marker this run just wrote and refusing. A genuinely second top-level run starts from a shell that
 * still carries the flag, finds the marker, and is refused as before. No new environment name is involved.
 *
 * Plain CommonJS like testMaxWorkers.cjs / testWorkerDb.cjs: runner configs require it, and no package
 * may import another's source.
 */

const ENV_FLAG = 'MANDREL_TEST_REQUIRE_FRESH_DB';
const MARKER_TABLE = 'test_db_used_marker';
/** Exit code for "refused / could not measure" — the gate's third state, never 0 and never a test failure. */
const EXIT_REFUSED = 2;

/** Postgres error codes meaning "the marker table is not there" / "somebody else just made it". */
const PG_UNDEFINED_TABLE = '42P01';
const PG_DUPLICATE_TABLE = '42P07';
const PG_UNIQUE_VIOLATION = '23505';

const isoOf = (v) => (v instanceof Date ? v.toISOString() : String(v));

/**
 * Decide what the run does. Pure over its inputs: `query(sql)` resolves to an array of rows.
 *
 * @param {{ env?: Record<string, string|undefined>, query: (sql: string) => Promise<any[]>, now?: () => Date }} args
 * @returns {Promise<{ outcome: 'skip' } | { outcome: 'proceed', db: string, firstRun: string }
 *   | { outcome: 'refuse', db: string, firstRun: string } | { outcome: 'could-not-measure', reason: string }>}
 */
async function decide({ env = process.env, query, now = () => new Date() }) {
  if (env[ENV_FLAG] !== '1') return { outcome: 'skip' };
  const db = env.DATABASE_NAME;
  if (!db) return { outcome: 'could-not-measure', reason: `${ENV_FLAG}=1 but DATABASE_NAME is unset` };

  const readMarker = async () => {
    const rows = await query(`SELECT first_run FROM ${MARKER_TABLE} ORDER BY first_run LIMIT 1`);
    return rows.length > 0 ? isoOf(rows[0].first_run) : null;
  };

  try {
    const seen = await readMarker();
    if (seen !== null) return { outcome: 'refuse', db, firstRun: seen };
  } catch (e) {
    if (!e || e.code !== PG_UNDEFINED_TABLE) return { outcome: 'could-not-measure', reason: describe(e) };
  }

  // Absent. One statement creates the table AND records the time, so a marker can never exist without one.
  const iso = now().toISOString();
  try {
    await query(`CREATE TABLE ${MARKER_TABLE} AS SELECT '${iso}'::timestamptz AS first_run`);
    // This run owns the marker: nothing started inside it may re-check (see TOP-LEVEL RUNS ONLY above).
    delete env[ENV_FLAG];
    return { outcome: 'proceed', db, firstRun: iso };
  } catch (e) {
    if (e && (e.code === PG_DUPLICATE_TABLE || e.code === PG_UNIQUE_VIOLATION)) {
      // Lost a race with a concurrent run on the same database: it is used.
      try {
        const seen = await readMarker();
        if (seen !== null) return { outcome: 'refuse', db, firstRun: seen };
      } catch (e2) {
        return { outcome: 'could-not-measure', reason: describe(e2) };
      }
    }
    return { outcome: 'could-not-measure', reason: describe(e) };
  }
}

function describe(e) {
  const m = e && e.message ? e.message : String(e);
  return `marker query failed: ${m.split('\n')[0]}`;
}

/**
 * Run the guard against the database the environment names, and END THE PROCESS with exit 2 on refuse or
 * could-not-measure. Returns normally only for skip / proceed.
 *
 * @param {{ Client: new (cfg: object) => { connect(): Promise<void>, query(sql: string): Promise<{ rows: any[] }>, end(): Promise<void> },
 *           env?: Record<string, string|undefined>, exit?: (code: number) => void, write?: (line: string) => void,
 *           now?: () => Date }} args
 */
async function enforce({ Client, env = process.env, exit = process.exit, write = (l) => process.stderr.write(`${l}\n`), now }) {
  if (env[ENV_FLAG] !== '1') return { outcome: 'skip' };
  let client = null;
  let verdict;
  try {
    client = new Client({
      host: env.DATABASE_HOST,
      port: env.DATABASE_PORT ? Number(env.DATABASE_PORT) : undefined,
      user: env.DATABASE_USER,
      password: env.DATABASE_PASSWORD,
      database: env.DATABASE_NAME,
    });
    await client.connect();
    verdict = await decide({ env, query: async (sql) => (await client.query(sql)).rows, now });
  } catch (e) {
    verdict = { outcome: 'could-not-measure', reason: `could not connect: ${String(e && e.message ? e.message : e).split('\n')[0]}` };
  } finally {
    if (client) {
      try { await client.end(); } catch { /* the verdict is already decided */ }
    }
  }
  if (verdict.outcome === 'refuse') {
    write(`TEST-DB-USED db=${verdict.db} first-run=${verdict.firstRun}`);
    write('  an earlier run has used this database; reset it with the repo test-database reset script under scripts/ (exit 2: not measured)');
    exit(EXIT_REFUSED);
  } else if (verdict.outcome === 'could-not-measure') {
    write(`COULD NOT MEASURE: the fresh-database guard could not read its marker (${verdict.reason}); refusing to run (exit 2)`);
    exit(EXIT_REFUSED);
  }
  return verdict;
}

module.exports = { ENV_FLAG, MARKER_TABLE, EXIT_REFUSED, decide, enforce };
