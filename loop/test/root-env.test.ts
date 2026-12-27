import { describe, expect, it } from 'vitest';
import { childEnv } from '../src/auth.js';
import { defaultCriticDeps, runCritic } from '../src/critic.js';
import { FakeBoard } from '../src/board/fake.js';
import { parseConfig } from '../src/settings.js';
import { runWorker } from '../src/worker.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHarness, TASK_ID } from './support/worker-harness.js';

const SANDBOX = 'IS_SANDBOX';
const base = { PATH: '/bin', HOME: '/h', LANG: 'C', [SANDBOX]: 'inherited-must-not-leak' };

describe('childEnv allowRoot', () => {
  it('adds IS_SANDBOX=1 only when allowRoot is true, and never inherits the caller\'s', () => {
    expect(childEnv(base, { allowRoot: true })[SANDBOX]).toBe('1');
    expect(childEnv(base, { allowRoot: false })).not.toHaveProperty(SANDBOX);
    expect(childEnv(base)).not.toHaveProperty(SANDBOX);
  });
});

describe('worker child env with allowRoot', () => {
  const dump = (root: string): string => `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(join(root, 'env.json'))}, JSON.stringify(process.env));
fs.writeFileSync('w.txt', 'x');
execFileSync('git', ['add', '-A']);
execFileSync('git', ['-c', 'user.email=f@x', '-c', 'user.name=F', 'commit', '-q', '-m', 'w']);
`;
  for (const allowRoot of [true, false]) {
    it(`worker.allowRoot=${allowRoot}: IS_SANDBOX ${allowRoot ? 'is' : 'is not'} in the worker env`, async () => {
      const h = makeHarness('', {}, { CLAUDE_CODE_OAUTH_TOKEN: 'o' });
      writeFileSync(join(h.bin, 'claude'), dump(h.root));
      const config = parseConfig(
        JSON.stringify({
          mandrel: { url: 'http://localhost:8080', project: 'p' },
          repos: { 'demo-repo': { path: h.repo, gate: 'true' } },
          models: { worker: 'w-model', critic: 'c-model' },
          workdir: join(h.root, 'work'),
          worker: { allowRoot },
        }),
        h.root,
      );
      const res = await runWorker(TASK_ID, { board: h.board, config, env: h.env });
      expect(res?.outcome).toBe('built');
      const env = JSON.parse(readFileSync(join(h.root, 'env.json'), 'utf8')) as Record<string, string>;
      if (allowRoot) expect(env[SANDBOX]).toBe('1');
      else expect(env).not.toHaveProperty(SANDBOX);
    });
  }
});

describe('critic child env with allowRoot', () => {
  for (const allowRoot of [true, false]) {
    it(`worker.allowRoot=${allowRoot}: IS_SANDBOX ${allowRoot ? 'is' : 'is not'} in the critic env`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'loop-critic-root-'));
      const repo = join(root, 'repo');
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo });
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
      const config = parseConfig(
        JSON.stringify({
          mandrel: { url: 'http://localhost:8080', project: 'p' },
          models: { worker: 'w', critic: 'c' },
          repos: { 'repo:r': { path: repo, gate: 'true' } },
          workdir: join(root, 'work'),
          worker: { allowRoot },
        }),
        root,
      );
      const board = new FakeBoard();
      const t = await board.create({
        title: 'T', description: 'D', stage: 'verifying', tags: ['repo:r'], dependencies: [],
        punch: { doneWhen: [{ text: 'x', owner: 'lane', proof: 'x' }], proofKind: 'test', branch: 'b', sha },
      });
      const claim = await board.claim(t.id);
      if (!claim.ok) throw new Error('claim');
      const real = defaultCriticDeps({ PATH: process.env.PATH, HOME: root });
      let seen: NodeJS.ProcessEnv | undefined;
      await runCritic(board, config, t.id, claim.claimId, {
        ...real,
        card: 'CARD',
        exec: (cmd, args, o) => {
          if (cmd !== 'git') seen = o.env;
          return cmd === 'git' ? real.exec(cmd, args, o) : { status: 0, stdout: '', stderr: '' };
        },
      });
      expect(seen).toBeDefined();
      if (allowRoot) expect(seen![SANDBOX]).toBe('1');
      else expect(seen).not.toHaveProperty(SANDBOX);
    });
  }
});
