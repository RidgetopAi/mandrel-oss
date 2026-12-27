/**
 * dockerRuntimeLayout.test.ts — the three shipped images' RUNTIME layouts resolve their
 * dependencies (v0.83.8 backend image died with `Cannot find module 'express'`).
 *
 * No container runtime: helpers/dockerRuntimeLayout.ts interprets each Dockerfile (real
 * `npm ci` with the Dockerfile's own flags, COPY --from geometry, ln/mkdir) into a temp dir.
 *
 * BUILD OUTPUTS (packages/contracts/dist, backend dist, mcp-server dist, frontend build): used when
 * present, otherwise produced by the Dockerfile's own build command (the gate runs jest before any
 * build). A failing build fails the suite; nothing is skipped.
 * NOT COVERED: the nightly STAGE 0b `Cannot find package 'pg'` (an earlier change attempt 1, GREEN on attempt 2) was
 * not reproducible and is not an image-layout defect; this suite does not claim to guard it.
 * NEEDS the npm registry (a real `npm ci`); the gate's lockfile stages have the same need.
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import {
  BuiltLayout,
  REPO_ROOT,
  bareSpecifiers,
  buildRuntimeLayout,
  probeSpecifiers,
  resolveBuiltLoggerDir,
} from './helpers/dockerRuntimeLayout';

jest.setTimeout(15 * 60 * 1000);

const nodeRequire = (cwd: string, spec: string) =>
  spawnSync(process.execPath, ['-e', `require(${JSON.stringify(spec)})`], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production' },
  });

function unresolved(
  layout: BuiltLayout,
  cwdContainer: string,
  distRel: string,
  mode: 'cjs' | 'esm',
) {
  const cwd = layout.at(cwdContainer);
  const specs = bareSpecifiers(path.join(cwd, distRel));
  expect(specs.length).toBeGreaterThan(5); // guard: the scan must actually find dependencies
  return { specs, bad: probeSpecifiers(cwd, specs, mode).filter((r) => !r.ok) };
}

describe('Command backend image runtime layout (mandrel-command/backend/Dockerfile)', () => {
  let layout: BuiltLayout;
  beforeAll(() => {
    layout = buildRuntimeLayout('mandrel-command/backend/Dockerfile');
  });
  afterAll(() => layout?.dispose());

  it('runs from the backend dir with dist, the preflight scripts and contracts present', () => {
    expect(layout.workdir).toBe('/app/mandrel-command/backend');
    for (const p of [
      '/app/mandrel-command/backend/dist/server.js',
      '/app/mandrel-command/backend/scripts/preflight-dist.cjs',
      '/app/packages/contracts/dist',
    ]) {
      expect(fs.existsSync(layout.at(p))).toBe(true);
    }
  });

  it('the built logger writes its files to /app/logs, the log mount point the image creates', () => {
    const logDir = resolveBuiltLoggerDir(layout, '/app/mandrel-command/backend/dist');
    expect(logDir).toBe('/app/logs');
    expect(fs.existsSync(layout.at(logDir))).toBe(true); // the directory the build file creates
  });

  it("`require('express')` resolves from the backend working dir", () => {
    const r = nodeRequire(layout.at(layout.workdir), 'express');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it("`require('express')` resolves from where a HOISTED package sits (the v0.83.8 hole)", () => {
    // swagger-ui-express is hoisted to the root node_modules and requires its peer `express`
    // FROM THERE; with express nested only under the backend this was the crash.
    const r = nodeRequire(layout.at('/app/node_modules/swagger-ui-express'), 'express');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it("every top-level dependency of dist's entry tree loads (not merely resolves)", () => {
    const { bad } = unresolved(layout, layout.workdir, 'dist', 'cjs');
    expect(bad).toEqual([]);
  });

  it('the start script prerequisite (preflight-dist) passes in the layout', () => {
    const r = spawnSync(process.execPath, ['scripts/preflight-dist.cjs'], {
      cwd: layout.at(layout.workdir),
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
  });
});

describe('mcp-server image runtime layout (mcp-server/Dockerfile)', () => {
  let layout: BuiltLayout;
  beforeAll(() => {
    layout = buildRuntimeLayout('mcp-server/Dockerfile');
  });
  afterAll(() => layout?.dispose());

  it("`require('pg')` resolves from the mcp-server working dir", () => {
    expect(layout.workdir).toBe('/app/mcp-server');
    const r = nodeRequire(layout.at(layout.workdir), 'pg');
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it("every top-level dependency of dist's entry tree loads", () => {
    expect(fs.existsSync(layout.at('/app/mcp-server/dist/main.js'))).toBe(true);
    const { bad } = unresolved(layout, layout.workdir, 'dist', 'esm');
    expect(bad).toEqual([]);
  });

  it('carries the sources the entrypoint (tsx scripts/migrate.ts; tsx src/main.ts) runs', () => {
    for (const p of ['scripts/migrate.ts', 'src/main.ts', 'docker-entrypoint.sh']) {
      expect(fs.existsSync(layout.at(path.posix.join(layout.workdir, p)))).toBe(true);
    }
  });
});

describe('Command frontend image runtime layout (mandrel-command/frontend/Dockerfile)', () => {
  it('serves the built bundle + nginx.conf (a static stage: nothing to resolve at runtime)', () => {
    const layout = buildRuntimeLayout('mandrel-command/frontend/Dockerfile');
    try {
      expect(fs.existsSync(layout.at('/usr/share/nginx/html/index.html'))).toBe(true);
      expect(fs.existsSync(layout.at('/etc/nginx/conf.d/default.conf'))).toBe(true);
    } finally {
      layout.dispose();
    }
  });
});

it('REPO_ROOT resolves to the workspace root', () => {
  expect(fs.existsSync(path.join(REPO_ROOT, 'packages', 'contracts', 'package.json'))).toBe(true);
});
