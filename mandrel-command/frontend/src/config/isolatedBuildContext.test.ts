// @vitest-environment node
/**
 * The frontend production build config must load with NOTHING but mandrel-command/ present
 *. The command images build with mandrel-command/ as the Docker
 * context; v0.79.0 shipped a vite.config.ts that required repo-root config/testMaxWorkers.cjs and the
 * image build died with "failed to load config ... Cannot find module" while every gate stage was green.
 *
 * Two isolated copies, loaded the way `vite build` loads its config (vite.loadConfigFromFile):
 *   1. mandrel-command/ alone, no repo root above it;
 *   2. frontend/ alone — what the frontend Dockerfile's builder stage actually COPYs (frontend/ + manifests).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfigFromFile } from 'vite';

const COMMAND_ROOT = path.resolve(__dirname, '../../..'); // mandrel-command/
/** Nearest installed node_modules at or above mandrel-command/ — npm workspaces hoist deps to the repo root. */
function installedNodeModules(): string {
  for (let d = COMMAND_ROOT; ; d = path.dirname(d)) {
    const candidate = path.join(d, 'node_modules');
    if (fs.existsSync(path.join(candidate, 'vite'))) return candidate;
    if (path.dirname(d) === d) throw new Error('no node_modules containing vite above mandrel-command/ — run npm ci at the repo root');
  }
}
const SKIP = new Set(['node_modules', 'build', 'dist', '.git']);
const LOAD_TIMEOUT_MS = Number(process.env.MANDREL_ISOLATED_LOAD_TIMEOUT_MS ?? 60_000);

let sandbox: string;

/** Copy `src` to `dest`, skipping heavy/derived dirs; then link the installed deps so imports resolve. */
function isolate(src: string, dest: string): void {
  fs.cpSync(src, dest, { recursive: true, filter: (p) => !SKIP.has(path.basename(p)) });
}

async function loadProd(configFile: string, mode: string = 'production') {
  const loaded = await loadConfigFromFile({ command: 'build', mode }, configFile, path.dirname(configFile));
  expect(loaded, `vite could not load ${configFile}`).not.toBeNull();
  return loaded!.config as { build?: { outDir?: string }; test?: { maxWorkers?: number } };
}

describe('frontend config loads in an isolated Docker-like context', () => {
  beforeAll(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-isolated-'));
  });
  afterAll(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('mandrel-command/ alone (no repo root): production config loads', async () => {
    const root = path.join(sandbox, 'whole', 'mandrel-command');
    isolate(COMMAND_ROOT, root);
    // Deps live in the real tree; link them so `vite`/plugin imports resolve inside the copy.
    fs.symlinkSync(installedNodeModules(), path.join(root, 'node_modules'));
    expect(fs.existsSync(path.join(sandbox, 'whole', 'config'))).toBe(false); // no repo-root siblings
    const cfg = await loadProd(path.join(root, 'frontend', 'vite.config.ts'));
    expect(cfg.build?.outDir).toBe('build');
  }, LOAD_TIMEOUT_MS);

  it('frontend/ alone (the Dockerfile builder COPY shape): production config loads, helper untouched', async () => {
    const root = path.join(sandbox, 'fe', 'mandrel-command');
    isolate(path.join(COMMAND_ROOT, 'frontend'), path.join(root, 'frontend'));
    fs.symlinkSync(installedNodeModules(), path.join(root, 'node_modules'));
    expect(fs.existsSync(path.join(root, 'shared'))).toBe(false);
    const cfg = await loadProd(path.join(root, 'frontend', 'vite.config.ts'));
    expect(cfg.build?.outDir).toBe('build');
  }, LOAD_TIMEOUT_MS);

  it('mandrel-command/ alone, test mode: the shared cap helper still resolves MANDREL_TEST_MAX_WORKERS', async () => {
    const root = path.join(sandbox, 'whole', 'mandrel-command');
    const prev = process.env.MANDREL_TEST_MAX_WORKERS;
    process.env.MANDREL_TEST_MAX_WORKERS = '3';
    try {
      const cfg = await loadProd(path.join(root, 'frontend', 'vite.config.ts'), 'test');
      expect(cfg.test?.maxWorkers).toBe(3);
    } finally {
      if (prev === undefined) delete process.env.MANDREL_TEST_MAX_WORKERS;
      else process.env.MANDREL_TEST_MAX_WORKERS = prev;
    }
  }, LOAD_TIMEOUT_MS);
});
