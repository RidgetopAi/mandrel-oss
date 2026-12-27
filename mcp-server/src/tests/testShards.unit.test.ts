/**
 * W3.8b: the shard runner's decision logic. No real database and no real vitest child: the
 * planner and the checks are pure, and executePlan is driven through an injected process runner.
 * Every plan is built from an explicit env, so this file passes whatever worker-database or
 * worker-cap variables the invoking shell holds.
 *
 * Run alone:  npx vitest run src/tests/testShards.unit.test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Env = Record<string, string | undefined>;
interface Outcome { code: number | null; signal?: string | null; stdout?: string }
interface Call { command: string; args: string[]; env?: Env; capture?: boolean }
interface Child {
  shard: number; total: number; database: string; tmpDir: string; reportFile: string;
  command: string; args: string[]; envOverrides: Env;
}
interface Plan {
  mode: 'serial' | 'parallel';
  migrations: Array<{ database: string; command: string; args: string[]; envOverrides: Env }>;
  list: { command: string; args: string[] } | null;
  children: Child[];
}
interface Runner {
  planRun: (p: { vitestArgs: string[]; env: Env; tmpRoot: string; resolve?: (env: Env) => unknown }) => Plan;
  executePlan: (plan: Plan, o: { env: Env; run: (c: Call) => Promise<Outcome> }) => Promise<number>;
  worstExit: (r: Outcome[]) => number;
  exitCodeOf: (r: Outcome) => number;
  checkUnion: (expected: string[], ran: string[][]) => { ok: boolean; missing: string[]; duplicated: string[]; unexpected: string[] };
  parseListOutput: (stdout: string, root?: string) => string[];
  parseReportFiles: (json: string, root?: string) => string[];
  makeShardTmpRoot: (base?: string) => string;
  shardTmpDir: (root: string, k: number) => string;
  PACKAGE_ROOT: string;
}

const W = (n: number): string => `DATABASE_NAME_SCRATCH_W${n}`;
const SCRIPT = path.resolve(__dirname, '../../scripts/test-shards.mjs');
const ROOT = path.resolve(__dirname, '../..');

let runner: Runner;
let tmpRoot: string;

beforeEach(async () => {
  runner = (await import(pathToFileURL(SCRIPT).href)) as Runner;
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tsu-'));
});
afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const parallelEnv = (n: number): Env => Object.fromEntries(Array.from({ length: n }, (_, i) => [W(i + 1), `db${i + 1}`]));
const file = (name: string): string => path.join(ROOT, 'src/tests', name);

describe('planRun: serial', () => {
  it('is exactly one `vitest run` with the given args: no --shard, no migrate, env unchanged', () => {
    const env: Env = { PATH: '/bin', [W(1)]: 'only-one', DATABASE_NAME: 'run_db' };
    const plan = runner.planRun({ vitestArgs: ['src/tests/a.test.ts', '--bail'], env, tmpRoot });
    expect(plan.mode).toBe('serial');
    expect(plan.migrations).toEqual([]);
    expect(plan.children).toHaveLength(1);
    expect(plan.children[0].command).toBe('npx');
    expect(plan.children[0].args).toEqual(['vitest', 'run', 'src/tests/a.test.ts', '--bail']);
    expect(plan.children[0].args.join(' ')).not.toContain('--shard');
    expect(plan.children[0].envOverrides).toEqual({});
  });

  it('serial when the cap leaves fewer than two databases', () => {
    const plan = runner.planRun({ vitestArgs: [], env: { ...parallelEnv(3), MANDREL_TEST_MAX_WORKERS: '1' }, tmpRoot });
    expect(plan.mode).toBe('serial');
  });

  it('executes as one child with the caller env, no migrate, and returns its exit code', async () => {
    const env: Env = { PATH: '/bin', FOO: 'bar' };
    const plan = runner.planRun({ vitestArgs: ['x'], env, tmpRoot });
    const calls: Call[] = [];
    const code = await runner.executePlan(plan, { env, run: async (c) => { calls.push(c); return { code: 7 }; } });
    expect(code).toBe(7);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['vitest', 'run', 'x']);
    expect(calls[0].env).toEqual(env);
  });
});

describe('planRun: parallel', () => {
  it('gives child k database k, and a TMPDIR no other child has', () => {
    const plan = runner.planRun({ vitestArgs: ['src/tests/a.test.ts'], env: parallelEnv(3), tmpRoot });
    expect(plan.mode).toBe('parallel');
    expect(plan.children.map((c) => c.args.find((a) => a.startsWith('--shard=')))).toEqual(['--shard=1/3', '--shard=2/3', '--shard=3/3']);
    expect(plan.children.map((c) => c.envOverrides.DATABASE_NAME)).toEqual(['db1', 'db2', 'db3']);
    for (const key of ['DATABASE_NAME', 'TMPDIR']) {
      const values = plan.children.map((c) => c.envOverrides[key]);
      expect(new Set(values).size, key).toBe(3);
    }
    for (const c of plan.children) {
      expect(c.envOverrides.TMPDIR && path.dirname(c.envOverrides.TMPDIR)).toBe(tmpRoot);
      expect(c.args).toContain('src/tests/a.test.ts');
    }
  });

  it('gives each child its own census path when the caller asked for one, and none otherwise', () => {
    const withCensus = runner.planRun({ vitestArgs: [], env: { ...parallelEnv(3), MANDREL_1B_CENSUS_FILE: '/x/census.json' }, tmpRoot });
    expect(withCensus.children.map((c) => c.envOverrides.MANDREL_1B_CENSUS_FILE)).toEqual([
      '/x/census.json.shard1', '/x/census.json.shard2', '/x/census.json.shard3',
    ]);
    const without = runner.planRun({ vitestArgs: [], env: parallelEnv(3), tmpRoot });
    for (const c of without.children) expect(Object.keys(c.envOverrides)).not.toContain('MANDREL_1B_CENSUS_FILE');
  });

  it('the cap limits the shard count', () => {
    const plan = runner.planRun({ vitestArgs: [], env: { ...parallelEnv(4), MANDREL_TEST_MAX_WORKERS: '2' }, tmpRoot });
    expect(plan.children).toHaveLength(2);
    expect(plan.migrations.map((m) => m.database)).toEqual(['db1', 'db2']);
  });

  it('keeps a caller-chosen reporter and does not add the default one', () => {
    const plan = runner.planRun({ vitestArgs: ['--reporter=verbose'], env: parallelEnv(2), tmpRoot });
    expect(plan.children[0].args).toContain('--reporter=verbose');
    expect(plan.children[0].args).not.toContain('--reporter=default');
    expect(plan.children[0].args).toContain('--reporter=json');
  });

  it('a resolver gap propagates (the runner has no database logic of its own)', () => {
    expect(() => runner.planRun({ vitestArgs: [], env: { [W(1)]: 'a', [W(3)]: 'c' }, tmpRoot })).toThrow(W(2));
  });
});

describe('executePlan: parallel', () => {
  const fakeRun = (log: string[], opts: { outcome?: (c: Call) => Outcome; files: string[]; skipShard?: number; runTwice?: string }) =>
    async (c: Call): Promise<Outcome> => {
      const isChild = c.args.includes('run');
      if (c.args.includes('list')) {
        log.push('list');
        return { code: 0, stdout: opts.files.map((f) => path.relative(ROOT, f)).join('\n') + '\n' };
      }
      if (!isChild) {
        log.push(`migrate:${c.env?.DATABASE_NAME}`);
        return { code: 0 };
      }
      const shard = Number(/--shard=(\d+)\//.exec(c.args.join(' '))?.[1]);
      log.push(`child:${shard}:${c.env?.DATABASE_NAME}`);
      const out = c.args.find((a) => a.startsWith('--outputFile.json='))?.slice('--outputFile.json='.length) as string;
      const mine = opts.files.filter((_, i) => i % 2 === shard - 1);
      if (opts.runTwice && shard === 2) mine.push(opts.runTwice);
      if (opts.skipShard !== shard) fs.writeFileSync(out, JSON.stringify({ testResults: mine.map((name) => ({ name })) }));
      return opts.outcome?.(c) ?? { code: 0 };
    };

  const files = [file('a.test.ts'), file('b.test.ts'), file('c.test.ts'), file('d.test.ts')];
  const setup = () => {
    const env = parallelEnv(2);
    return { env, plan: runner.planRun({ vitestArgs: [], env, tmpRoot }) };
  };

  it('migrates every worker database before the first child starts', async () => {
    const { env, plan } = setup();
    const log: string[] = [];
    const code = await runner.executePlan(plan, { env, run: fakeRun(log, { files }) });
    expect(code).toBe(0);
    const firstChild = log.findIndex((l) => l.startsWith('child:'));
    expect(log.slice(0, firstChild)).toEqual(expect.arrayContaining(['migrate:db1', 'migrate:db2']));
    expect(log.filter((l) => l.startsWith('migrate:'))).toHaveLength(2);
    expect(log.filter((l) => l.startsWith('child:')).sort()).toEqual(['child:1:db1', 'child:2:db2']);
  });

  it('a failed migrate exits non-zero and starts no child', async () => {
    const { env, plan } = setup();
    const log: string[] = [];
    const run = async (c: Call): Promise<Outcome> => {
      log.push(c.args.join(' '));
      return c.env?.DATABASE_NAME === 'db2' && c.args.includes('scripts/migrate.ts') ? { code: 3 } : { code: 0 };
    };
    const code = await runner.executePlan(plan, { env, run });
    expect(code).toBe(3);
    expect(log.some((l) => l.includes('vitest'))).toBe(false);
  });

  it('exit code is the worst child, not the first', async () => {
    const { env, plan } = setup();
    const outcome = (c: Call): Outcome => (c.env?.DATABASE_NAME === 'db1' ? { code: 1 } : { code: 4 });
    const code = await runner.executePlan(plan, { env, run: fakeRun([], { files, outcome }) });
    expect(code).toBe(4);
  });

  it('a signal-killed child is a failure', async () => {
    const { env, plan } = setup();
    const outcome = (c: Call): Outcome => (c.env?.DATABASE_NAME === 'db2' ? { code: null, signal: 'SIGKILL' } : { code: 0 });
    const code = await runner.executePlan(plan, { env, run: fakeRun([], { files, outcome }) });
    expect(code).not.toBe(0);
  });

  it('the union check fails naming a file no shard ran', async () => {
    const { env, plan } = setup();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await runner.executePlan(plan, { env, run: fakeRun([], { files, skipShard: 2 }) });
      expect(code).not.toBe(0);
      const text = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(text).toContain('MISSING');
      expect(text).toContain(file('b.test.ts'));
      expect(text).toContain(file('d.test.ts'));
    } finally {
      stderr.mockRestore();
    }
  });

  it('the union check fails naming a file run twice', async () => {
    const { env, plan } = setup();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await runner.executePlan(plan, { env, run: fakeRun([], { files, runTwice: file('a.test.ts') }) });
      expect(code).not.toBe(0);
      const text = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(text).toContain('DUPLICATED');
      expect(text).toContain(file('a.test.ts'));
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('worstExit / exitCodeOf', () => {
  it('takes the worst code', () => {
    expect(runner.worstExit([{ code: 0 }, { code: 2 }, { code: 1 }])).toBe(2);
    expect(runner.worstExit([{ code: 1 }, { code: 0 }])).toBe(1);
    expect(runner.worstExit([{ code: 0 }, { code: 0 }])).toBe(0);
  });

  it('counts a signal-killed child (null code) as a failure', () => {
    expect(runner.exitCodeOf({ code: null, signal: 'SIGKILL' })).toBe(128 + os.constants.signals.SIGKILL);
    expect(runner.exitCodeOf({ code: null, signal: null })).toBeGreaterThan(0);
    expect(runner.worstExit([{ code: 0 }, { code: null, signal: 'SIGTERM' }])).toBeGreaterThan(0);
  });
});

describe('checkUnion', () => {
  it('passes when the shards partition the expected files', () => {
    expect(runner.checkUnion(['a', 'b', 'c'], [['a', 'c'], ['b']])).toEqual({ ok: true, missing: [], duplicated: [], unexpected: [] });
  });

  it('names a missing file', () => {
    const r = runner.checkUnion(['a', 'b', 'c'], [['a'], ['b']]);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(['c']);
  });

  it('names a file run twice (across shards)', () => {
    const r = runner.checkUnion(['a', 'b'], [['a', 'b'], ['b']]);
    expect(r.ok).toBe(false);
    expect(r.duplicated).toEqual(['b']);
  });

  it('names a file run that vitest did not list', () => {
    const r = runner.checkUnion(['a'], [['a'], ['z']]);
    expect(r.ok).toBe(false);
    expect(r.unexpected).toEqual(['z']);
  });
});

describe('parsers', () => {
  it('parses vitest list output to absolute paths', () => {
    expect(runner.parseListOutput('src/tests/a.test.ts\n\nsrc/tests/b.test.ts\n', '/r')).toEqual(['/r/src/tests/a.test.ts', '/r/src/tests/b.test.ts']);
  });

  it('parses a JSON report to absolute paths', () => {
    const json = JSON.stringify({ testResults: [{ name: '/r/src/tests/a.test.ts' }, { name: 'src/tests/b.test.ts' }] });
    expect(runner.parseReportFiles(json, '/r')).toEqual(['/r/src/tests/a.test.ts', '/r/src/tests/b.test.ts']);
  });
});

/** The clean gate's own TMPDIR length: every sandbox this runs in must be at least this deep. */
const GATE_TMPDIR_BYTES = 59;
const SUN_PATH_LIMIT = 108;

/** Random suffix length fs.mkdtempSync appends to its prefix. */
const MKDTEMP_SUFFIX_BYTES = 6;

/**
 * A base directory whose absolute path is GATE_TMPDIR_BYTES bytes (or the shortest a mkdtemp can reach above that).
 * When os.tmpdir() is already that long it IS the base and nothing is created under it (`top` is null), so a
 * gate-length TMPDIR is never nested deeper. Otherwise one directory is made whose own name lands the path on the
 * gate's length. `top` is the only thing this helper creates; the caller removes it.
 */
function paddedBase(): { top: string | null; base: string } {
  const tmp = os.tmpdir();
  const room = GATE_TMPDIR_BYTES - Buffer.byteLength(tmp, 'utf8') - path.sep.length - MKDTEMP_SUFFIX_BYTES;
  if (Buffer.byteLength(tmp, 'utf8') >= GATE_TMPDIR_BYTES) return { top: null, base: tmp };
  const top = fs.mkdtempSync(path.join(tmp, 'p'.repeat(Math.max(room, 0))));
  return { top, base: top };
}

describe('shard TMPDIRs under a gate-length base (tsx unix socket, sun_path 108)', () => {
  let top: string | null;
  let base: string;
  let roots: string[];
  beforeEach(() => {
    ({ top, base } = paddedBase());
    roots = [];
  });
  afterEach(() => {
    for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
    if (top) fs.rmSync(top, { recursive: true, force: true });
  });

  it('every child gets a worst tsx pipe path under 108 bytes; a base 60 characters deeper is refused', () => {
    const euid = process.geteuid?.() ?? 0;
    const root = runner.makeShardTmpRoot(base);
    roots.push(root);
    expect(Buffer.byteLength(base, 'utf8')).toBeGreaterThanOrEqual(GATE_TMPDIR_BYTES);
    const plan = runner.planRun({ vitestArgs: [], env: parallelEnv(3), tmpRoot: root });
    expect(plan.children).toHaveLength(3);
    for (const c of plan.children) {
      const tmp = c.envOverrides.TMPDIR as string;
      expect(tmp).toBe(runner.shardTmpDir(root, c.shard));
      const worst = path.join(tmp, `tsx-${euid}`, '4194304.pipe');
      expect(Buffer.byteLength(worst, 'utf8'), worst).toBeLessThan(SUN_PATH_LIMIT);
    }
    const deep = path.join(root, 'd'.repeat(60));
    expect(() => runner.planRun({ vitestArgs: [], env: parallelEnv(3), tmpRoot: deep })).toThrow(/sun_path/);
  });

  it('two concurrent tsx children in one shard dir both run (no EADDRINUSE / EINVAL on the socket)', async () => {
    const root = runner.makeShardTmpRoot(base);
    roots.push(root);
    const dir = runner.shardTmpDir(root, 1);
    fs.mkdirSync(dir, { recursive: true });
    const tsxCli = createRequire(path.join(ROOT, 'package.json')).resolve('tsx/cli');
    const start = (ms: number) =>
      new Promise<{ code: number | null; stderr: string; child: ReturnType<typeof spawn> }>((resolve) => {
        const child = spawn(process.execPath, [tsxCli, '-e', `setTimeout(()=>{},${ms})`], {
          cwd: ROOT,
          env: { ...process.env, TMPDIR: dir },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr?.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
        child.on('close', (code) => resolve({ code, stderr, child }));
        started.push(child);
      });
    const started: Array<ReturnType<typeof spawn>> = [];
    const first = start(3500);
    // tsx creates its socket directory, then binds. Give it that moment, then start the second
    // child while the first is still alive.
    const sockDir = path.join(dir, `tsx-${process.geteuid?.() ?? 0}`);
    for (let i = 0; i < 100 && !fs.existsSync(sockDir); i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 700));
    expect(started[0].exitCode).toBeNull();
    const second = await start(300);
    expect(started[0].exitCode).toBeNull();
    const firstResult = await first;
    expect(second.stderr).not.toMatch(/EADDRINUSE|EINVAL/);
    expect(second.code).toBe(0);
    expect(firstResult.code).toBe(0);
  }, 30_000);
});
