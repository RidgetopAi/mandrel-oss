/**
 * A SUITE THAT NEEDS ITS OWN DATABASE MUST BE A DECLARED SCRATCH ROLE.
 *
 * GUARDS-CLASS: derived-db-without-scratch-role
 *
 * THE CLASS. A suite that terminates connections cannot run in the run DB, so it makes its own:
 * `${DATABASE_NAME}_<suffix>` through scripts/provision-test-db.sh. In a punch lane / walk sandbox
 * that can never work — the run DB is `ra_lane_*` (the provisioner's ci_*-only guard refuses the
 * derived name), the lane role has no CREATEDB and sudo is blocked — so the suite fails in EVERY
 * lane and every critic has to discount it (dbEventsReconnect parked an earlier punch after five
 * could-not-measure walks; poolSurvivesDatastoreBounce had the same shape). The fix is a SCRATCH
 * ROLE: declared in scripts/config/scratch-db-roles.json (and in the runtime picker's
 * `laneDbScratchRoles`), provisioned per run by the lane, named in DATABASE_NAME_SCRATCH_<ROLE>.
 *
 * THE CHOKE POINT. Every way a suite gets a database other than the run DB passes through one of
 * two things a lane cannot do: run scripts/provision-test-db.sh, or pg_terminate_backend (the
 * reason it needs another DB at all). So the scan bans those TOKENS on any code line, not the
 * call shapes they happen to appear in today (a `${SUITE_DB}_x` regex found 0 of the 2 real
 * suites when it was tried — a suffix constant spliced as `${A}${B}` slips every shape-regex).
 *
 * THE POPULATION, and why it is the whole one: every tracked-or-new (`git ls-files --cached
 * --others --exclude-standard`) .ts/.tsx/.js/.mjs/.cjs/.sh file under mcp-server/src,
 * mandrel-command/ and scripts/test — the three trees whose suites run against Postgres (vitest,
 * the Command jest packages, the shell suites). Untracked files count so a lane's uncommitted new
 * suite is caught before it is committed. scripts/*.sh outside scripts/test are the gate and the
 * provisioner themselves, not suites.
 *
 * EXCEPTIONS are co-located, never a list here: a file carrying
 * `scratch-db-exempt-file: <reason>` in a comment is skipped. Over-match is the safe direction for
 * a ban — a string that merely NAMES the provisioner in an error message is a visible false
 * positive that earns a marker, while an unmatched real offender would be silent.
 */
import { describe, test, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// scratch-db-exempt-file: this is the guard; it names the tokens it bans.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const REGISTRY_PATH = path.join(REPO, 'scripts', 'config', 'scratch-db-roles.json');
const ENV_EXAMPLE = path.join(REPO, '.env.example');

const SCAN_ROOTS = ['mcp-server/src', 'mandrel-command', 'scripts/test'];
const SCAN_EXT = /\.(ts|tsx|js|mjs|cjs|sh)$/;
const TOKENS = ['provision-test-db', 'pg_terminate_backend'];
const EXEMPT_RE = /scratch-db-exempt-file:\s*\S.{7,}/;
const COMMENT_LINE = /^\s*(\/\/|\*|\/\*|#)/;
/** Same id rule as the runtime picker's laneDbScratchRolesProblem. */
const ROLE_RE = /^[a-z0-9]{1,12}$/;

interface Registry {
  envKeyPrefix: string;
  roles: Record<string, string[]>;
  /** W3.8a: per-worker DB roles read by one shared resolver (files[0]); no token-holder suite. */
  workerRoles?: Record<string, string[]>;
}

export interface ScanResult {
  /** Files with ≥1 token on a code line → the lines that hold them. */
  holders: Map<string, number[]>;
  exempt: Set<string>;
}

/** List the population; throws (a loud RED, never an empty green) if git cannot answer. */
export function population(repo: string): string[] {
  const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...SCAN_ROOTS], { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ls-files could not list the population (rc=${r.status}): ${r.stderr}`);
  return r.stdout.split('\n').filter((f) => f !== '' && SCAN_EXT.test(f) && !f.includes('/node_modules/') && fs.existsSync(path.join(repo, f)));
}

/** Scan files for token-holding CODE lines and file-level exemptions. Pure over its reader. */
export function scan(files: readonly string[], read: (f: string) => string): ScanResult {
  const holders = new Map<string, number[]>();
  const exempt = new Set<string>();
  for (const f of files) {
    const lines = read(f).split('\n');
    if (lines.some((l) => COMMENT_LINE.test(l) && EXEMPT_RE.test(l))) exempt.add(f);
    const hits: number[] = [];
    lines.forEach((l, i) => {
      if (!COMMENT_LINE.test(l) && TOKENS.some((t) => l.includes(t))) hits.push(i + 1);
    });
    if (hits.length) holders.set(f, hits);
  }
  return { holders, exempt };
}

/** The file's text, or undefined when this tree does not carry it. */
function tryRead(read: (f: string) => string, f: string): string | undefined {
  try {
    return read(f);
  } catch {
    return undefined;
  }
}

/** Every problem with the tree against the registry; empty = GREEN. Pure. */
export function problems(reg: Registry, res: ScanResult, read: (f: string) => string, envExample: string): string[] {
  const out: string[] = [];
  const registered = new Map<string, string>();
  for (const [role, files] of Object.entries(reg.roles)) {
    if (!ROLE_RE.test(role)) out.push(`role "${role}" must match ${ROLE_RE}`);
    if (files.length === 0) out.push(`role "${role}" lists no files`);
    for (const f of files) registered.set(f, role);
    const key = `${reg.envKeyPrefix}${role.toUpperCase()}`;
    const suite = files[0];
    // A suite the public tree does not ship (a private gate suite) cannot be read there: skip its checks.
    if (suite !== undefined && tryRead(read, suite) !== undefined) {
      const reads = read(suite).split('\n').some((l) => !COMMENT_LINE.test(l) && (l.includes(`process.env.${key}`) || (suite.endsWith('.sh') && l.includes(`\${${key}`))));
      if (!reads) out.push(`role "${role}": its suite ${suite} never reads process.env.${key} (a .sh suite: \${${key}})`);
    }
    if (!new RegExp(`^${key}=$`, 'm').test(envExample)) out.push(`role "${role}": ${key}= is not declared in the root .env.example`);
  }
  for (const [role, files] of Object.entries(reg.workerRoles ?? {})) {
    if (!ROLE_RE.test(role)) out.push(`worker role "${role}" must match ${ROLE_RE}`);
    if (reg.roles[role] !== undefined) out.push(`worker role "${role}" is also a suite role`);
    if (files.length === 0) out.push(`worker role "${role}" lists no files`);
    const key = `${reg.envKeyPrefix}${role.toUpperCase()}`;
    const resolver = files[0];
    if (resolver !== undefined) {
      const reads = read(resolver).split('\n').some((l) => !COMMENT_LINE.test(l) && new RegExp(`\\benv\\.${key}\\b`).test(l));
      if (!reads) out.push(`worker role "${role}": its resolver ${resolver} never reads env.${key}`);
    }
    if (!new RegExp(`^${key}=$`, 'm').test(envExample)) out.push(`worker role "${role}": ${key}= is not declared in the root .env.example`);
  }
  for (const [f, role] of registered) {
    if (tryRead(read, f) !== undefined && !res.holders.has(f)) out.push(`role "${role}" registers ${f}, which holds no ${TOKENS.join('/')} code line (stale or missing)`);
  }
  for (const [f, lines] of res.holders) {
    if (registered.has(f) || res.exempt.has(f)) continue;
    out.push(
      `${f}:${lines.join(',')} needs a database other than the run DB (${TOKENS.join(' / ')}) but is no declared scratch role — ` +
        'add it to scripts/config/scratch-db-roles.json AND the runtime picker\'s laneDbScratchRoles, read its DATABASE_NAME_SCRATCH_<ROLE>, ' +
        'or (if it can never run without a superuser) mark it `scratch-db-exempt-file: <reason>`',
    );
  }
  return out;
}

const read = (f: string): string => fs.readFileSync(path.join(REPO, f), 'utf8');

// The registry ships in the public tree (the exporter keeps it public by an explicit exception).
// In a tree that lacks it the suite SKIPS with this named reason rather than
// crashing at collection on the missing file.
const REGISTRY_PRESENT = fs.existsSync(REGISTRY_PATH);
if (!REGISTRY_PRESENT) console.warn(`[scratchDbRoles] SKIPPED: scratch role registry absent at ${REGISTRY_PATH}`);

describe.skipIf(!REGISTRY_PRESENT)('every suite that needs its own DB is a declared scratch role', () => {
  const reg = (REGISTRY_PRESENT ? JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8')) : { envKeyPrefix: '', roles: {} }) as Registry;
  const files = population(REPO);
  const res = scan(files, read);

  test('the population is real: hundreds of files, and the two known role suites are seen holding a token', () => {
    // Positive pins so a blind scan (empty population, a broken reader) cannot read as clean.
    expect(files.length).toBeGreaterThan(300);
    expect(res.holders.has('mandrel-command/backend/src/__tests__/dbEventsReconnect.db.test.ts')).toBe(true);
    expect(res.holders.has('mcp-server/src/tests/poolSurvivesDatastoreBounce.contract.test.ts')).toBe(true);
  });

  test('no offender, no stale registration, every role suite reads its key and the key is declared', () => {
    expect(problems(reg, res, read, fs.readFileSync(ENV_EXAMPLE, 'utf8'))).toEqual([]);
  });

  test('the classifier itself: a fake offender is RED, a marked one is exempt, a comment is not a hit', () => {
    const fake: Record<string, string> = {
      'x/offender.test.ts': "spawnSync('bash', ['scripts/provision-test-db.sh', `${process.env.DATABASE_NAME}_x`]);",
      'x/marked.test.sh': '# scratch-db-exempt-file: tests the provisioner itself as the superuser\nbash scripts/provision-test-db.sh ci_x',
      'x/comment.test.ts': '// see scripts/provision-test-db.sh\n * pg_terminate_backend in prose',
    };
    const r = scan(Object.keys(fake), (f) => fake[f]);
    const p = problems({ envKeyPrefix: 'K_', roles: {} }, r, (f) => fake[f], '');
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/^x\/offender\.test\.ts:1 /);
  });
});
