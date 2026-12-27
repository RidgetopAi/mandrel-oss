#!/usr/bin/env node
/**
 * test-shards.mjs — run the mcp-server vitest suite as N process-level shards, each on its own
 * worker database.
 *
 *   cd mcp-server && node scripts/test-shards.mjs [vitest args]
 *
 * OPT-IN BY INVOCATION. Plain `npx vitest run` stays serial whatever the environment holds; only
 * this script fans out, and only when the shared resolver says there are two or more worker
 * databases.
 *
 * WHY SHARDS AND NOT A VITEST POOL
 *   A pool re-loads a cold module graph per file (measured 1.74x the CPU and slower overall). Two
 *   long-lived shard processes each keep their module graph warm (measured 1.08x CPU).
 *
 * WHERE THE DATABASES COME FROM
 *   Only from resolveWorkerDatabases() in mandrel-command/shared/testWorkerDb.cjs. This file reads
 *   no worker-database variable of its own, so the resolver stays the one place that counts them
 *   (contiguous from slot 1, capped by the shared worker cap, a gap throws). The runner never
 *   creates, clones or drops a database: it uses exactly the ones it is handed and migrates them.
 *
 * WHAT IT DOES
 *   serial   -> exactly one `npx vitest run <args>`, environment untouched, no --shard, no migrate,
 *               and that child's exit code is the runner's.
 *   parallel -> (1) migrate every worker database once with this package's own migrate script,
 *               before any child starts (a failed migrate starts no child);
 *               (2) start N children `npx vitest run --shard=k/N <args>`, child k with
 *               DATABASE_NAME = database k, its own TMPDIR (a fresh directory under the runner's
 *               os.tmpdir(), removed afterwards), so no two children share a run-scoped temp file;
 *               (3) exit with the worst child's code (a signal-killed child is a failure);
 *               (4) UNION CHECK: the files the children actually ran must be pairwise disjoint
 *               and their union must equal `npx vitest list --filesOnly <args>`; otherwise exit
 *               non-zero naming each missing or duplicated file.
 *
 * The decision logic is exported as pure functions (planRun, worstExit, checkUnion, ...) so the
 * unit test covers it without a database or a real vitest child.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The mcp-server package root: every child runs from here, whatever the caller's cwd. */
export const PACKAGE_ROOT = path.resolve(HERE, '..');

/**
 * Prefix of the per-run scratch directory under os.tmpdir(). Kept to 4 bytes (plus mkdtemp's 6)
 * because every shard's TMPDIR must leave room for tsx's unix socket path (see SUN_PATH_LIMIT).
 */
export const SHARD_TMP_PREFIX = 'mts-';
/** Prefix of a shard's directory under the run root: `s<k>`. */
export const SHARD_DIR_PREFIX = 's';
/**
 * Linux `sun_path` is 108 bytes including the trailing NUL, so a bound path must be at most 107
 * bytes. Node 22 truncates a longer bind path silently (every tsx then binds the same socket and
 * the second gets EADDRINUSE); node 24 reports EINVAL. Either way the shard cannot run tsx.
 */
export const SUN_PATH_LIMIT = 108;
/** The largest pid Linux hands out (pid_max ceiling): the longest `<pid>.pipe` basename tsx can use. */
export const MAX_PID = 4194304;
/** Env name of the path a vitest failure-census reporter writes to, when the caller configures one. */
const CENSUS_ENV = 'MANDREL_1B_CENSUS_FILE';
/**
 * Shard k writes its census to `<caller's path><this><k>` so N children never clobber one file.
 * A caller that merges the shard files must use the same suffix.
 */
export const CENSUS_SHARD_SUFFIX = '.shard';

/** Basename of a shard's JSON report inside its own TMPDIR (how the union check learns what ran). */
export const REPORT_BASENAME = 'report.json';
/** Exit code for a runner-level failure (migrate failed, union check failed, cannot plan). */
export const RUNNER_FAILURE_CODE = 1;

/** Create the per-run scratch root: `<base>/mts-XXXXXX`, a fresh directory. */
export function makeShardTmpRoot(base = os.tmpdir()) {
  return fs.mkdtempSync(path.join(base, SHARD_TMP_PREFIX));
}

/** Pure: shard k's TMPDIR under the run root. */
export function shardTmpDir(root, k) {
  return path.join(root, `${SHARD_DIR_PREFIX}${k}`);
}

/** Pure: the longest socket path tsx can bind when a child's TMPDIR is `tmpDir` (tsx uses `<tmp>/tsx-<euid>/<pid>.pipe`). */
export function worstTsxPipePath(tmpDir, euid = typeof process.geteuid === 'function' ? process.geteuid() : os.userInfo().username) {
  return path.join(tmpDir, `tsx-${euid}`, `${MAX_PID}.pipe`);
}

const requireCjs = createRequire(import.meta.url);

/** Load the shared resolver lazily so a test can inject its own. */
export function loadResolver() {
  return requireCjs(path.resolve(HERE, '../../mandrel-command/shared/testWorkerDb.cjs')).resolveWorkerDatabases;
}

const VITEST = { command: 'npx', baseArgs: ['vitest', 'run'] };
const MIGRATE = { command: 'npx', args: ['tsx', 'scripts/migrate.ts'] };
const LIST = { command: 'npx', baseArgs: ['vitest', 'list', '--filesOnly'] };

/**
 * Pure: turn (vitest args, environment, tmp root) into the run plan.
 *
 * @param {object} p
 * @param {string[]} p.vitestArgs      the caller's vitest arguments, passed through verbatim
 * @param {Record<string, string | undefined>} p.env
 * @param {string} p.tmpRoot           directory the per-child TMPDIRs live under (parallel only)
 * @param {(env: Record<string, string | undefined>) => ({ mode: 'serial' } | { mode: 'parallel', databases: string[] })} [p.resolve]
 */
export function planRun({ vitestArgs, env, tmpRoot, resolve = loadResolver() }) {
  const decision = resolve(env);
  if (decision.mode === 'serial') {
    return {
      mode: 'serial',
      migrations: [],
      list: null,
      children: [{ command: VITEST.command, args: [...VITEST.baseArgs, ...vitestArgs], envOverrides: {} }],
    };
  }

  const total = decision.databases.length;
  const hasReporter = vitestArgs.some((a) => a === '--reporter' || a.startsWith('--reporter='));
  const migrations = decision.databases.map((database) => ({
    database,
    command: MIGRATE.command,
    args: [...MIGRATE.args],
    envOverrides: { DATABASE_NAME: database },
  }));
  const children = decision.databases.map((database, i) => {
    const shard = i + 1;
    const tmpDir = shardTmpDir(tmpRoot, shard);
    const pipePath = worstTsxPipePath(tmpDir);
    const pipeBytes = Buffer.byteLength(pipePath, 'utf8');
    if (pipeBytes >= SUN_PATH_LIMIT) {
      throw new Error(
        `shard ${shard} TMPDIR is too long for tsx's unix socket: ${pipePath} is ${pipeBytes} bytes, ` +
          `but sun_path holds ${SUN_PATH_LIMIT - 1} (${SUN_PATH_LIMIT} with the NUL). Use a shorter TMPDIR.`,
      );
    }
    const reportFile = path.join(tmpDir, REPORT_BASENAME);
    return {
      shard,
      total,
      database,
      tmpDir,
      reportFile,
      command: VITEST.command,
      // The JSON report is how the union check sees which files a shard really ran. The default
      // reporter is kept alongside it unless the caller chose their own.
      args: [
        ...VITEST.baseArgs,
        `--shard=${shard}/${total}`,
        ...(hasReporter ? [] : ['--reporter=default']),
        '--reporter=json',
        `--outputFile.json=${reportFile}`,
        ...vitestArgs,
      ],
      envOverrides: {
        DATABASE_NAME: database,
        TMPDIR: tmpDir,
        // Only when the caller asked for a census: one file per child, never a shared path.
        ...(env[CENSUS_ENV] ? { [CENSUS_ENV]: `${env[CENSUS_ENV]}${CENSUS_SHARD_SUFFIX}${shard}` } : {}),
      },
    };
  });
  // The expected population: what vitest itself lists for the SAME caller args (no shard, no reporter).
  const list = { command: LIST.command, args: [...LIST.baseArgs, ...vitestArgs] };
  return { mode: 'parallel', migrations, list, children };
}

/**
 * Pure: the runner's exit code from the children's outcomes. The worst (largest) code wins; a child
 * killed by a signal is a failure even though it has no exit code.
 *
 * @param {Array<{ code: number | null, signal?: string | null }>} results
 */
export function worstExit(results) {
  let worst = 0;
  for (const r of results) {
    worst = Math.max(worst, exitCodeOf(r));
  }
  return worst;
}

/** Pure: one outcome as a non-negative exit code (signal -> 128+signo, or 1 if unknown). */
export function exitCodeOf({ code, signal }) {
  if (signal) {
    const signo = os.constants.signals[signal];
    return 128 + (typeof signo === 'number' ? signo : 1);
  }
  if (code === null || code === undefined) return RUNNER_FAILURE_CODE;
  return code;
}

/**
 * Pure: the union check. `expected` is the file list from `vitest list`; `ranByShard` is one array of
 * files per child.
 *
 * @param {string[]} expected
 * @param {string[][]} ranByShard
 * @returns {{ ok: boolean, missing: string[], duplicated: string[], unexpected: string[] }}
 */
export function checkUnion(expected, ranByShard) {
  const counts = new Map();
  for (const files of ranByShard) {
    for (const file of new Set(files)) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  const expectedSet = new Set(expected);
  const missing = [...expectedSet].filter((f) => !counts.has(f)).sort();
  const duplicated = [...counts].filter(([, n]) => n > 1).map(([f]) => f).sort();
  const unexpected = [...counts.keys()].filter((f) => !expectedSet.has(f)).sort();
  return { ok: missing.length === 0 && duplicated.length === 0 && unexpected.length === 0, missing, duplicated, unexpected };
}

/** Pure: human text for a failed union check, naming every file. */
export function formatUnionFailure({ missing, duplicated, unexpected }) {
  const lines = ['[test-shards] UNION CHECK FAILED'];
  for (const f of missing) lines.push(`  MISSING (listed by vitest, run by no shard): ${f}`);
  for (const f of duplicated) lines.push(`  DUPLICATED (run by more than one shard): ${f}`);
  for (const f of unexpected) lines.push(`  UNEXPECTED (run but not listed by vitest): ${f}`);
  return lines.join('\n');
}

/** Pure: the file paths out of `vitest list --filesOnly` stdout, normalised to absolute paths. */
export function parseListOutput(stdout, root = PACKAGE_ROOT) {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l) => path.resolve(root, l));
}

/** Pure: the test file paths out of a vitest JSON report, normalised to absolute paths. */
export function parseReportFiles(reportJson, root = PACKAGE_ROOT) {
  const parsed = typeof reportJson === 'string' ? JSON.parse(reportJson) : reportJson;
  const results = Array.isArray(parsed?.testResults) ? parsed.testResults : [];
  return results.map((r) => path.resolve(root, String(r.name)));
}

/** Pure: the environment a child gets: the caller's env with the plan's overrides applied. */
export function childEnv(env, envOverrides) {
  return { ...env, ...envOverrides };
}

// ─── execution (not unit-tested: it spawns real processes) ─────────────────────────────────────

/** Run one command; stdout/stderr go to `onLine(stream, line)`, or are inherited when absent. */
function runChild({ command, args, env, cwd = PACKAGE_ROOT, onLine, capture }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: onLine || capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    let captured = '';
    const pump = (stream, name) => {
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (capture && name === 'out') captured += chunk;
        if (!onLine) return;
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          onLine(name, buffer.slice(0, idx));
          buffer = buffer.slice(idx + 1);
        }
      });
      stream.on('end', () => {
        if (onLine && buffer !== '') onLine(name, buffer);
      });
    };
    if (child.stdout) pump(child.stdout, 'out');
    if (child.stderr) pump(child.stderr, 'err');
    child.on('error', (err) => {
      process.stderr.write(`[test-shards] could not start ${command}: ${err.message}\n`);
      resolve({ code: RUNNER_FAILURE_CODE, signal: null, stdout: captured });
    });
    child.on('close', (code, signal) => resolve({ code, signal, stdout: captured }));
    runChild.live.add(child);
    child.on('close', () => runChild.live.delete(child));
  });
}
runChild.live = new Set();

function log(message) {
  process.stdout.write(`[test-shards] ${message}\n`);
}

/** Run a plan. Returns the runner's exit code. `run` is the process runner (injectable for tests). */
export async function executePlan(plan, { env, run = runChild }) {
  if (plan.mode === 'serial') {
    log('serial: fewer than 2 worker databases; one `vitest run`, environment unchanged');
    const r = await run({ ...plan.children[0], env: childEnv(env, plan.children[0].envOverrides) });
    return exitCodeOf(r);
  }

  const total = plan.children.length;
  log(`parallel: ${total} shards on databases ${plan.children.map((c) => c.database).join(', ')}`);

  for (const m of plan.migrations) {
    log(`migrating ${m.database}`);
    const r = await run({ ...m, env: childEnv(env, m.envOverrides) });
    const code = exitCodeOf(r);
    if (code !== 0) {
      log(`migrate of ${m.database} failed (exit ${code}); no shard was started`);
      return code;
    }
    log(`migrated ${m.database}`);
  }

  const listing = await run({ ...plan.list, env, capture: true });
  const listCode = exitCodeOf(listing);
  if (listCode !== 0) {
    log(`\`vitest list\` failed (exit ${listCode}); no shard was started`);
    return listCode;
  }
  const expected = parseListOutput(listing.stdout);
  log(`vitest lists ${expected.length} test file(s)`);

  for (const c of plan.children) fs.mkdirSync(c.tmpDir, { recursive: true });
  const results = await Promise.all(
    plan.children.map((c) => {
      log(`starting shard ${c.shard}/${total} DATABASE_NAME=${c.database} TMPDIR=${c.tmpDir}`);
      return run({
        ...c,
        env: childEnv(env, c.envOverrides),
        onLine: (stream, line) => process[stream === 'err' ? 'stderr' : 'stdout'].write(`[shard ${c.shard}/${total}] ${line}\n`),
      }).then((r) => {
        log(`shard ${c.shard}/${total} finished: code=${r.code} signal=${r.signal ?? 'none'}`);
        return r;
      });
    }),
  );

  let code = worstExit(results);

  const ranByShard = plan.children.map((c) => {
    try {
      return parseReportFiles(fs.readFileSync(c.reportFile, 'utf8'));
    } catch (err) {
      log(`shard ${c.shard}/${total}: no readable JSON report (${err.message})`);
      return [];
    }
  });
  plan.children.forEach((c, i) => log(`shard ${c.shard}/${total} ran ${ranByShard[i].length} file(s)`));
  const union = checkUnion(expected, ranByShard);
  if (union.ok) {
    log(`union check OK: ${expected.length} file(s), each run exactly once`);
  } else {
    process.stderr.write(`${formatUnionFailure(union)}\n`);
    code = Math.max(code, RUNNER_FAILURE_CODE);
  }
  return code;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let tmpRoot;
  const cleanup = () => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  };
  const forward = (signal) => {
    for (const child of runChild.live) child.kill(signal);
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  try {
    tmpRoot = makeShardTmpRoot();
    const plan = planRun({ vitestArgs: argv, env, tmpRoot });
    return await executePlan(plan, { env });
  } catch (err) {
    process.stderr.write(`[test-shards] ${err instanceof Error ? err.message : String(err)}\n`);
    return RUNNER_FAILURE_CODE;
  } finally {
    cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
