/**
 * dockerRuntimeLayout.ts — reproduce a Dockerfile's RUNTIME file layout in a temp dir, with no
 * container runtime.
 *
 * WHY THIS EXISTS. v0.83.8 (the W3.1 npm-workspaces skeleton) built three images that all passed
 * every gate and then FAILED TO START: the Command backend died with `Cannot find module
 * 'express'`. The cause lives in the install/COPY geometry, not in any source file:
 *
 *   - the image installs `npm ci -w mandrel-command-backend --include-workspace-root=false`, so the
 *     ROOT package's own dependencies (root express@5) are not installed;
 *   - the backend pins express@4, so npm nests it at mandrel-command/backend/node_modules/express
 *     and leaves no root node_modules/express;
 *   - swagger-ui-express is HOISTED to the root node_modules and requires `express` as a peer, so
 *     from there the resolution walks root-ward and finds nothing.
 *
 * The same code, in the full workspace install every test and the gate use, resolves fine (root
 * express@5 is present). Nothing but the image layout could show it — hence this helper.
 *
 * HOW IT WORKS — it does not re-describe the Dockerfile, it INTERPRETS it, so a change to the
 * Dockerfile changes what the test measures (that is the mutation the critic applies):
 *   - FROM/WORKDIR/COPY (incl. `COPY --from=<stage>`) are executed against per-stage directories.
 *   - `RUN npm ci ...` / `npm rebuild ...` are executed FOR REAL (same flags, lockfile-exact) — but only in stages whose
 *     installed dependency tree a later `COPY --from` actually consumes (a node_modules dir or a
 *     workspace member dir). A builder-only install is skipped: nothing runtime reads it.
 *   - `RUN ln -s` / `mkdir -p` are executed (they shape the tree); `npm run build` / `tsc` /
 *     frontend builds are MATERIALISED from the workspace's build output; when that output is not
 *     there yet (the gate's jest stage runs before any build) the Dockerfile's own build command is
 *     run to produce it, and a failing build is a loud error, never a skip.
 *   - Everything else (apk/apt, chown, chmod, npm cache clean, tsx -g, rebuild, find -delete,
 *     md5 gates) cannot change what resolves and is reported in `skippedRuns`.
 * Unknown RUN shapes are reported, not silently ignored, so a new layout-changing RUN cannot hide.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { builtinModules } from 'module';
import * as os from 'os';
import * as path from 'path';

export const REPO_ROOT = path.resolve(__dirname, '../../../../..');

/** Wall-clock cap (ms) for one real `npm ci` inside a layout build. Named, not inlined. */
export const NPM_CI_TIMEOUT_MS = Number(process.env.MANDREL_LAYOUT_NPM_CI_TIMEOUT_MS ?? 600_000);

/** Wall-clock cap (ms) for building one workspace output a layout needs. */
export const BUILD_TIMEOUT_MS = Number(process.env.MANDREL_LAYOUT_BUILD_TIMEOUT_MS ?? 600_000);

/** Names that are build OUTPUT of a workspace and never part of a Docker host-COPY context. */
const CONTEXT_EXCLUDED_SEGMENTS = new Set(['node_modules', 'dist', 'build', '.git']);

interface Instruction {
  op: string;
  args: string;
}

export interface BuiltLayout {
  /** The directory standing in for the final stage's `/` . */
  root: string;
  /** Map a container path (`/app/...`) to its place inside `root`. */
  at(containerPath: string): string;
  /** RUN steps deliberately not executed (cannot change module resolution). */
  skippedRuns: string[];
  /** The final stage's WORKDIR (container path). */
  workdir: string;
  /** The final stage's declared ENV (`ENV k=v ...`, incl. backslash-continued multi-line form). */
  env: Record<string, string>;
  dispose(): void;
}

function parseDockerfile(file: string): Instruction[] {
  const physical = fs.readFileSync(file, 'utf8').split('\n');
  const out: Instruction[] = [];
  let acc = '';
  for (const raw of physical) {
    const trimmed = raw.trim();
    if (acc === '' && (trimmed === '' || trimmed.startsWith('#'))) continue;
    if (acc !== '' && trimmed.startsWith('#')) continue; // comment inside a continued instruction
    const cont = trimmed.endsWith('\\');
    acc += (acc ? ' ' : '') + (cont ? trimmed.slice(0, -1).trim() : trimmed);
    if (cont) continue;
    const m = /^(\w+)\s*(.*)$/.exec(acc);
    if (m) out.push({ op: m[1].toUpperCase(), args: m[2] });
    acc = '';
  }
  return out;
}

/** Parse the body of an `ENV` instruction: `k=v k2="v 2"` pairs, or the legacy `k v` form. */
function parseEnvArgs(args: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!/^\S+=/.test(args)) {
    const m = /^(\S+)\s+(.*)$/.exec(args);
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
    return out;
  }
  const re = /(\S+?)=(?:"((?:[^"\\]|\\.)*)"|(\S*))/g;
  for (const m of args.matchAll(re)) out[m[1]] = m[2] ?? m[3] ?? '';
  return out;
}

function workspaceMemberDirs(): string[] {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return (pkg.workspaces as string[]).map((w) => w.replace(/\/+$/, ''));
}

/** True if the path exists, counting a dangling symlink as present. */
function present(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function copyInto(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true, force: true });
}

function copyHostFiltered(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true,
    force: true,
    filter: (s) => {
      const rel = path.relative(REPO_ROOT, s);
      return !rel.split(path.sep).some((seg) => CONTEXT_EXCLUDED_SEGMENTS.has(seg));
    },
  });
}

/** Split `a && b \ c` RUN bodies into individual simple commands. */
function splitRun(body: string): string[] {
  return body
    .split('&&')
    .map((c) => c.trim().replace(/^retry_net\s+/, ''))
    .filter(Boolean);
}

/** `-w <name>` flags of an `npm run build`, mapped to the built output dir of that workspace. */
function builtOutputsFor(cmd: string, workdirHost: string, stageRoot: string): string[] | null {
  const rootOf = (container: string) => path.join(stageRoot, container);
  const ws = /npm run build -w (\S+)/.exec(cmd);
  if (ws) {
    const map: Record<string, [string, string]> = {
      '@mandrel/contracts': ['packages/contracts', 'dist'],
      'mandrel-command-backend': ['mandrel-command/backend', 'dist'],
      'mandrel-command-frontend': ['mandrel-command/frontend', 'build'],
    };
    const hit = map[ws[1]];
    if (!hit) throw new Error(`dockerRuntimeLayout: no built-output mapping for workspace ${ws[1]}`);
    return [hit[0], hit[1], rootOf('app')];
  }
  if (/^npx tsc -p tsconfig\.build\.json/.test(cmd)) {
    const rel = path.relative(path.join(stageRoot, 'app'), workdirHost);
    return [rel, 'dist', rootOf('app')];
  }
  return null;
}

/**
 * Build the layout the FINAL stage of `dockerfile` (a repo-relative path) produces.
 * Caller must `dispose()`.
 */
export function buildRuntimeLayout(dockerfileRel: string): BuiltLayout {
  const instructions = parseDockerfile(path.join(REPO_ROOT, dockerfileRel));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mandrel-layout-'));
  const members = workspaceMemberDirs();

  // Pass 1: which stages' installed dependency trees does a later COPY --from consume?
  const consumed = new Set<string>();
  for (const i of instructions) {
    if (i.op !== 'COPY') continue;
    const m = /--from=(\S+)\s+(.*)$/.exec(i.args);
    if (!m) continue;
    const parts = m[2].trim().split(/\s+/).slice(0, -1);
    for (const p of parts) {
      const rel = p.replace(/^\/app\//, '').replace(/\/+$/, '');
      if (rel === 'node_modules' || rel.endsWith('/node_modules') || members.includes(rel)) {
        consumed.add(m[1]);
      }
    }
  }

  const skippedRuns: string[] = [];
  let stage = '';
  let stageRoot = '';
  let workdir = '/';
  let env: Record<string, string> = {};
  const stageRoots = new Map<string, string>();
  let lastStageName = '';

  for (const { op, args } of instructions) {
    if (op === 'FROM') {
      const m = /^(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(args)!;
      stage = (m[2] ?? `stage${stageRoots.size}`).toLowerCase();
      lastStageName = stage;
      stageRoot = path.join(tmp, stage);
      fs.mkdirSync(stageRoot, { recursive: true });
      stageRoots.set(stage, stageRoot);
      workdir = '/';
      env = {};
      continue;
    }
    const host = (c: string) => path.join(stageRoot, c);
    const abs = (p: string) => (p.startsWith('/') ? p : path.posix.join(workdir, p));

    if (op === 'ENV') {
      env = { ...env, ...parseEnvArgs(args) };
    } else if (op === 'WORKDIR') {
      workdir = abs(args.trim());
      fs.mkdirSync(host(workdir), { recursive: true });
    } else if (op === 'COPY') {
      const fromM = /--from=(\S+)/.exec(args);
      const rest = args.replace(/--\S+\s*/g, '').trim().split(/\s+/);
      const dst = rest.pop()!;
      const dstAbs = abs(dst);
      const dstIsDir = dst.endsWith('/') || rest.length > 1;
      for (const src of rest) {
        let srcHost: string;
        if (fromM) {
          const other = stageRoots.get(fromM[1].toLowerCase());
          if (!other) throw new Error(`COPY --from=${fromM[1]}: unknown stage`);
          srcHost = path.join(other, src);
        } else {
          srcHost = path.join(REPO_ROOT, src);
        }
        if (!present(srcHost)) {
          throw new Error(
            `dockerRuntimeLayout: COPY source missing: ${fromM ? `--from=${fromM[1]} ` : ''}${src}` +
              ` (stage "${stage}"). If it is a build output, run the workspace build first.`,
          );
        }
        const st = fs.statSync(srcHost);
        if (st.isDirectory()) {
          (fromM ? copyInto : copyHostFiltered)(srcHost, host(dstAbs));
        } else {
          const target = dstIsDir ? path.join(host(dstAbs), path.basename(srcHost)) : host(dstAbs);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(srcHost, target);
        }
      }
    } else if (op === 'RUN') {
      for (const cmd of splitRun(args)) {
        if (/^npm (ci|rebuild)\b/.test(cmd)) {
          if (!consumed.has(stage)) {
            skippedRuns.push(`[${stage}] ${cmd} (dependency tree not consumed by a later stage)`);
            continue;
          }
          const argv = cmd.split(/\s+/).slice(1);
          const r = spawnSync('npm', [...argv, '--no-audit', '--no-fund'], {
            cwd: host(workdir),
            encoding: 'utf8',
            timeout: NPM_CI_TIMEOUT_MS,
            env: { ...process.env, NODE_ENV: '' }, // env-read: object-passthrough(child npm/node inherits the caller env; NODE_ENV pinned)
          });
          if (r.status !== 0) {
            throw new Error(`[${stage}] ${cmd} failed rc=${r.status}\n${r.stdout}\n${r.stderr}`);
          }
        } else if (/^ln -s\s/.test(cmd)) {
          const [, , target, link] = cmd.split(/\s+/);
          const linkHost = host(abs(link));
          fs.mkdirSync(path.dirname(linkHost), { recursive: true });
          if (!present(linkHost)) fs.symlinkSync(target, linkHost);
        } else if (/^mkdir -p\s/.test(cmd)) {
          for (const d of cmd.split(/\s+/).slice(2)) fs.mkdirSync(host(abs(d)), { recursive: true });
        } else {
          const built = builtOutputsFor(cmd, host(workdir), stageRoot);
          if (built) {
            const [member, outDir] = built;
            const from = path.join(REPO_ROOT, member, outDir);
            if (!fs.existsSync(from)) {
              // The gate runs its jest stage BEFORE any build, so a missing output is produced
              // here by the Dockerfile's own build command (never skipped, never faked).
              const r = spawnSync('sh', ['-c', cmd], {
                cwd: /^npm run build -w/.test(cmd) ? REPO_ROOT : path.join(REPO_ROOT, member),
                encoding: 'utf8',
                timeout: BUILD_TIMEOUT_MS,
                env: { ...process.env, NODE_ENV: '' }, // env-read: object-passthrough(child npm/node inherits the caller env; NODE_ENV pinned)
              });
              if (r.status !== 0 || !fs.existsSync(from)) {
                throw new Error(`dockerRuntimeLayout: building ${member}/${outDir} ("${cmd}") failed rc=${r.status}\n${r.stdout}\n${r.stderr}`);
              }
            }
            copyInto(from, path.join(stageRoot, 'app', member, outDir));
          } else {
            skippedRuns.push(`[${stage}] ${cmd}`);
          }
        }
      }
    }
  }

  const root = stageRoots.get(lastStageName)!;
  return {
    root,
    workdir,
    env,
    skippedRuns,
    at: (c) => path.join(root, c),
    dispose: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

const PACKAGE_NAME = /^(@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*(\/[\w./-]+)?$/;

/** Bare package specifiers (`pkg`, `@scope/pkg`) a compiled tree requires/imports, tests excluded. */
export function bareSpecifiers(distDir: string): string[] {
  const found = new Set<string>();
  const re = /(?:require\(\s*|from\s+|import\(\s*)["']([^"'./][^"']*)["']/g;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === '__tests__' || e.name === 'node_modules') continue;
        walk(p);
      } else if (/\.(c|m)?js$/.test(e.name) && !/\.(test|spec)\.(c|m)?js$/.test(e.name)) {
        // Strip comments so prose such as `// ... from the cache` is not read as an import.
        const code = fs
          .readFileSync(p, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
        for (const m of code.matchAll(re)) {
          const spec = m[1];
          if (spec.startsWith('node:') || !PACKAGE_NAME.test(spec)) continue;
          const parts = spec.split('/');
          const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
          if (!builtinModules.includes(name)) found.add(spec);
        }
      }
    }
  };
  walk(distDir);
  return [...found].sort();
}

export interface ProbeResult {
  spec: string;
  ok: boolean;
  error?: string;
}

/**
 * In a child node process whose cwd is `cwdHost`, LOAD each specifier (require, then import()
 * as fallback) and report only module-NOT-FOUND failures as unresolved — a package that loads
 * but throws for another reason (needs env, a DB) did resolve, which is all this asserts.
 * Loading (not merely resolving) is what exposes peer-dependency holes such as
 * swagger-ui-express -> express.
 */
export function probeSpecifiers(
  cwdHost: string,
  specs: string[],
  mode: 'cjs' | 'esm' = 'cjs',
): ProbeResult[] {
  const script = `
    const { createRequire } = require('module');
    const req = createRequire(process.cwd() + '/');
    const specs = JSON.parse(process.argv[1]);
    const mode = process.argv[2];
    const missing = (e) => e && (e.code === 'MODULE_NOT_FOUND' || e.code === 'ERR_MODULE_NOT_FOUND' ||
      /Cannot find (module|package)/.test(String(e.message)));
    (async () => {
      const out = [];
      for (const spec of specs) {
        try {
          if (mode === 'esm') await import(spec); else req(spec);
          out.push({ spec, ok: true });
        } catch (e) {
          out.push(missing(e)
            ? { spec, ok: false, error: String(e.message).trim().split('\\n')[0] }
            : { spec, ok: true });
        }
      }
      process.stdout.write(JSON.stringify(out));
    })();
  `;
  const r = spawnSync(process.execPath, ['-e', script, JSON.stringify(specs), mode], {
    cwd: cwdHost,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, NODE_ENV: 'production' }, // env-read: object-passthrough(child npm/node inherits the caller env; NODE_ENV pinned)
  });
  if (r.status !== 0) throw new Error(`probe failed rc=${r.status}\n${r.stderr}`);
  return JSON.parse(r.stdout) as ProbeResult[];
}

/**
 * The directory (container path) the BUILT logger (`<distDir>/config/logger.js`, a container path
 * inside `layout`) writes its log files to, resolved in the layout with the final stage's WORKDIR
 * as cwd and ONLY the image's declared ENV (the caller's shell env is deliberately not passed, so
 * an ambient LOG_DIR cannot mask a missing ENV line). The compiled logger is loaded for real; its
 * rotate-file transport is intercepted so the filename it computed is captured and nothing is
 * created on the host.
 */
export function resolveBuiltLoggerDir(layout: BuiltLayout, distDir: string): string {
  const loggerHost = layout.at(path.posix.join(distDir, 'config/logger.js'));
  const script = `
    const Module = require('module');
    const os = require('os'); const path = require('path');
    const captured = [];
    const load = Module._load;
    Module._load = function (request, ...rest) {
      const mod = load.call(this, request, ...rest);
      if (request !== 'winston-daily-rotate-file') return mod;
      const Real = mod.default || mod;
      class Spy extends Real {
        constructor(o) {
          captured.push(o.filename);
          super({ ...o, filename: path.join(os.tmpdir(), 'layout-logger-spy-%DATE%.log') });
        }
      }
      return mod.default ? { ...mod, default: Spy } : Spy;
    };
    require(process.argv[1]);
    const dirs = [...new Set(captured.map((f) => path.dirname(f)))];
    process.stdout.write(JSON.stringify(dirs));
    process.exit(0);
  `;
  const r = spawnSync(process.execPath, ['-e', script, loggerHost], {
    cwd: layout.at(layout.workdir),
    encoding: 'utf8',
    timeout: 120_000,
    env: { PATH: process.env.PATH ?? '', ...layout.env }, // env-read: object-passthrough(PATH only; the rest is the image's declared ENV)
  });
  if (r.status !== 0) throw new Error(`resolveBuiltLoggerDir failed rc=${r.status}\n${r.stderr}`);
  const dirs = JSON.parse(r.stdout) as string[];
  if (dirs.length !== 1) throw new Error(`expected one log directory, got ${JSON.stringify(dirs)}`);
  // A relative-to-__dirname default lands under the layout root on the host: map it back to a
  // container path.
  const d = dirs[0];
  return d.startsWith(layout.root) ? d.slice(layout.root.length) || '/' : d;
}
