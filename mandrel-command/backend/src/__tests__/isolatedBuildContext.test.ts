/**
 * The backend build config (tsconfig.json, what `npm run build` = `tsc` compiles) must succeed with
 * NOTHING but mandrel-command/ present — the command images build
 * with mandrel-command/ as the Docker context. Copies mandrel-command/ alone into a temp dir (no repo
 * root above it) and runs the real tsc there. A static guard
 * covers the same invariant for every file without needing deps.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const COMMAND_ROOT = path.resolve(__dirname, '../../..'); // mandrel-command/
const SKIP = new Set(['node_modules', 'build', 'dist', '.git']);
const TSC_TIMEOUT_MS = Number(process.env.MANDREL_ISOLATED_TSC_TIMEOUT_MS ?? 280_000);

describe('backend build config in an isolated mandrel-command/-only context', () => {
  let sandbox: string;
  beforeAll(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-isolated-be-'));
  });
  afterAll(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('tsc -p backend/tsconfig.json --noEmit succeeds', () => {
    const root = path.join(sandbox, 'mandrel-command');
    fs.cpSync(COMMAND_ROOT, root, { recursive: true, filter: (p) => !SKIP.has(path.basename(p)) });
    // Deps are hoisted to the repo-root node_modules under npm workspaces; a
    // mandrel-command-local node_modules, when present, wins.
    const nm = [COMMAND_ROOT, path.resolve(COMMAND_ROOT, '..')].map((d) => path.join(d, 'node_modules')).find((d) => fs.existsSync(d))!;
    fs.symlinkSync(nm, path.join(root, 'node_modules'));
    const backendModules = path.join(COMMAND_ROOT, 'backend', 'node_modules');
    if (fs.existsSync(backendModules)) fs.symlinkSync(backendModules, path.join(root, 'backend', 'node_modules'));
    const tsc = path.join(nm, 'typescript', 'bin', 'tsc');
    const r = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--noEmit'], {
      cwd: path.join(root, 'backend'),
      encoding: 'utf8',
    });
    expect(`${r.stdout}${r.stderr}`.trim()).toBe('');
    expect(r.status).toBe(0);
  }, TSC_TIMEOUT_MS);
});
