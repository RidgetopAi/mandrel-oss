/**
 * Contract: the three images build from the REPO ROOT, so the workspace package
 * `packages/contracts` is inside every image (W3.1 P1).
 *
 * WHY THIS IS A TEST AND NOT A BUILD: the gate has no container runtime. The failure it
 * guards is silent until a release host runs `docker compose -f docker-compose.build.yml
 * build`: a Dockerfile that installs before copying the root lockfile or packages/contracts
 * resolves `@mandrel/contracts` to nothing and the image build dies there — not here. So the
 * shape of the build is asserted by parsing it:
 *
 *   1. every service in docker-compose.build.yml AND docker-compose.yml that builds from a
 *      Dockerfile uses the repo root as its build context, and the Dockerfile path it names
 *      exists under that context;
 *   2. in every Dockerfile those services name, EVERY stage that runs `npm ci` has already
 *      COPYed the root package.json, the root package-lock.json and packages/contracts, and
 *      some stage COPYs the contracts SOURCE (not just its manifest) before building it;
 *   3. the root .dockerignore lets packages/contracts through (an allow-list that forgets it
 *      would make 1 and 2 true and the build still fail).
 *
 * No YAML dependency (mcp-server declares none): the `build:` block is read by indentation,
 * like helpers/composeEnv.ts.
 */
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve, normalize, join } from 'node:path';
import { readRepoFile } from './helpers/composeEnv.js';

const ROOT = resolve(__dirname, '../../..');

/** The compose files whose build contexts this contract holds. */
const COMPOSE_FILES = ['docker-compose.build.yml', 'docker-compose.yml'] as const;
/** The workspace package every image must carry. */
const CONTRACTS_DIR = 'packages/contracts';

interface BuildSpec { file: string; service: string; context: string; dockerfile: string }

/** Every compose service with a `build:` block, with its `context` and `dockerfile` values. */
function buildSpecs(file: string): BuildSpec[] {
  const lines = readRepoFile(file).split('\n');
  const indentOf = (l: string) => l.length - l.trimStart().length;
  const specs: BuildSpec[] = [];
  let service: string | null = null;
  let inServices = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (indentOf(l) === 0) { inServices = /^services:\s*$/.test(l); service = null; continue; }
    if (!inServices) continue;
    if (indentOf(l) === 2) { service = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(l)?.[1] ?? null; continue; }
    if (service && indentOf(l) === 4 && /^ {4}build:\s*$/.test(l)) {
      let context = '';
      let dockerfile = '';
      for (const b of lines.slice(i + 1)) {
        if (b.trim() === '' || b.trimStart().startsWith('#')) continue;
        if (indentOf(b) <= 4) break;
        if (indentOf(b) !== 6) continue;
        const m = /^ {6}(context|dockerfile):\s*(\S+)\s*$/.exec(b);
        if (m && m[1] === 'context') context = m[2].replace(/^["']|["']$/g, '');
        if (m && m[1] === 'dockerfile') dockerfile = m[2].replace(/^["']|["']$/g, '');
      }
      specs.push({ file, service, context, dockerfile });
    }
  }
  return specs;
}

interface Stage { name: string; line: number; instructions: { line: number; op: string; args: string }[] }

/** A Dockerfile as stages of instructions (line continuations joined, comments dropped). */
function parseDockerfile(rel: string): Stage[] {
  const raw = readRepoFile(rel).split('\n');
  const stages: Stage[] = [];
  for (let i = 0; i < raw.length; i++) {
    let text = raw[i];
    if (text.trimStart().startsWith('#') || text.trim() === '') continue;
    const line = i + 1;
    while (text.trimEnd().endsWith('\\') && i + 1 < raw.length) {
      i++;
      if (raw[i].trimStart().startsWith('#')) continue;
      text = text.trimEnd().slice(0, -1) + ' ' + raw[i].trim();
    }
    const m = /^\s*([A-Za-z]+)\s+(.*)$/.exec(text);
    if (!m) continue;
    const op = m[1].toUpperCase();
    if (op === 'FROM') {
      const alias = /\sAS\s+(\S+)\s*$/i.exec(m[2]);
      stages.push({ name: alias ? alias[1] : `stage${stages.length}`, line, instructions: [] });
    } else if (stages.length > 0) {
      stages[stages.length - 1].instructions.push({ line, op, args: m[2].trim() });
    }
  }
  return stages;
}

/** COPY sources (flags such as --from/--chown dropped; the last token is the destination). */
function copySources(args: string): { fromStage: boolean; sources: string[] } {
  const toks = args.split(/\s+/).filter(Boolean);
  const fromStage = toks.some((t) => t.startsWith('--from='));
  const plain = toks.filter((t) => !t.startsWith('--'));
  return { fromStage, sources: plain.slice(0, -1) };
}

const norm = (p: string) => normalize(p.replace(/^\.\//, '')).replace(/\/$/, '');
const isRoot = (ctx: string) => norm(resolve(ROOT, ctx)) === norm(ROOT);

const allSpecs = COMPOSE_FILES.flatMap((f) => buildSpecs(f));
const dockerfiles = [...new Set(allSpecs.map((s) => norm(join(s.context, s.dockerfile))))].sort();

describe('compose build contexts are the repo root', () => {
  it('finds the three code services in each compose file (a population of zero judges nothing)', () => {
    for (const f of COMPOSE_FILES) {
      const names = buildSpecs(f).map((s) => s.service).sort();
      expect(names, `${f}: build services`).toEqual(['mandrel-command-backend', 'mandrel-command-frontend', 'mcp-server']);
    }
  });

  it.each(allSpecs.map((s) => [`${s.file} ${s.service}`, s] as const))('%s: context is the repo root and the Dockerfile exists under it', (_label, s) => {
    expect(s.context, `${s.file} ${s.service}: no build.context`).not.toBe('');
    expect(isRoot(s.context), `${s.file} ${s.service}: context ${s.context} is not the repo root`).toBe(true);
    expect(s.dockerfile, `${s.file} ${s.service}: no build.dockerfile`).not.toBe('');
    expect(existsSync(resolve(ROOT, s.context, s.dockerfile)), `${s.file} ${s.service}: ${s.dockerfile} does not exist under ${s.context}`).toBe(true);
  });
});

describe('every Dockerfile carries the workspace into its install stages', () => {
  it('compose names exactly the three Dockerfiles', () => {
    expect(dockerfiles).toEqual(['mandrel-command/backend/Dockerfile', 'mandrel-command/frontend/Dockerfile', 'mcp-server/Dockerfile']);
  });

  it.each(dockerfiles.map((d) => [d] as const))('%s: each stage that runs npm ci COPYs root package.json, root package-lock.json and packages/contracts first', (rel) => {
    const stages = parseDockerfile(rel);
    const installing = stages.filter((st) => st.instructions.some((i) => i.op === 'RUN' && /\bnpm ci\b/.test(i.args)));
    expect(installing.length, `${rel}: no stage runs npm ci — the scan measured nothing`).toBeGreaterThan(0);
    for (const st of installing) {
      const ciAt = st.instructions.findIndex((i) => i.op === 'RUN' && /\bnpm ci\b/.test(i.args));
      const before = st.instructions.slice(0, ciAt).filter((i) => i.op === 'COPY' && !copySources(i.args).fromStage);
      const sources = before.flatMap((i) => copySources(i.args).sources.map(norm));
      expect(sources, `${rel} stage ${st.name}: root package.json not COPYed before npm ci`).toContain('package.json');
      expect(sources, `${rel} stage ${st.name}: root package-lock.json not COPYed before npm ci`).toContain('package-lock.json');
      expect(
        sources.some((s) => s === CONTRACTS_DIR || s.startsWith(`${CONTRACTS_DIR}/`)),
        `${rel} stage ${st.name}: ${CONTRACTS_DIR} not COPYed before npm ci (the workspace link would dangle)`,
      ).toBe(true);
    }
  });

  it.each(dockerfiles.map((d) => [d] as const))('%s: COPYs the contracts SOURCE and builds it before the consumer is built', (rel) => {
    const flat = parseDockerfile(rel).flatMap((st) => st.instructions.map((i) => ({ ...i, stage: st.name })));
    const srcCopy = flat.findIndex((i) => i.op === 'COPY' && !copySources(i.args).fromStage
      && copySources(i.args).sources.map(norm).some((s) => s === CONTRACTS_DIR));
    expect(srcCopy, `${rel}: no COPY of the whole ${CONTRACTS_DIR} directory (only its manifest cannot be built)`).toBeGreaterThanOrEqual(0);
    const build = flat.findIndex((i, idx) => idx > srcCopy && i.op === 'RUN' && /npm run build -w @mandrel\/contracts/.test(i.args));
    expect(build, `${rel}: ${CONTRACTS_DIR} is copied but never built (npm run build -w @mandrel/contracts)`).toBeGreaterThan(srcCopy);
  });
});

describe('the root .dockerignore lets the workspace through', () => {
  it('allows packages/contracts, the root manifest and lockfile', () => {
    const lines = readRepoFile('.dockerignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    for (const want of [`!${CONTRACTS_DIR}`, '!package.json', '!package-lock.json']) {
      expect(lines, `.dockerignore: missing ${want}`).toContain(want);
    }
  });
});
