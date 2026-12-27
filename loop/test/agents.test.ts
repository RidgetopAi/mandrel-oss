import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentNames, registerAgent, requireAgent, unregisterAgent, type AgentAdapter } from '../src/agents/index.js';
import { claudeRunner } from '../src/plan.js';
import { ConfigError, parseConfig } from '../src/settings.js';
import { runWorker } from '../src/worker.js';
import { makeHarness, TASK_ID } from './support/worker-harness.js';

const base = {
  mandrel: { url: 'http://localhost:8080', project: 'p' },
  models: { worker: 'm-a', critic: 'm-b' },
};
const load = (o: Record<string, unknown>) => parseConfig(JSON.stringify({ ...base, ...o }), '/cfg', { home: '/h' });

const FAKE_NAME = 'fakeagent';
const FAKE_COST = 3.5;

/** A test-only adapter: runs the binary named by FAKEAGENT_BIN, with its own flags and its own result format. */
const fakeAdapter: AgentAdapter = {
  name: FAKE_NAME,
  binFor: (env) => env.FAKEAGENT_BIN ?? 'fakeagent',
  buildCommand: (s) => ({ bin: fakeAdapter.binFor(s.env), args: ['run', `--as=${s.role}`, `--m=${s.model ?? ''}`], input: s.brief }),
  parseResult: (stdout) => {
    const m = /^FAKE-RESULT (\S+) cost=(\S+)$/m.exec(stdout);
    return m ? { text: m[1]!, costUsd: Number(m[2]) } : { text: stdout, costUsd: null };
  },
};

afterEach(() => unregisterAgent(FAKE_NAME));

describe('claude adapter (agent unset)', () => {
  const claude = requireAgent('claude');
  const env = {};

  it('builds exactly the command lines the loop has always run', () => {
    expect(claude.buildCommand({ role: 'worker', brief: 'B', model: 'w', permissionMode: 'bypassPermissions', env }).args).toEqual([
      '-p', '--permission-mode', 'bypassPermissions', '--output-format', 'json', '--model', 'w',
    ]);
    expect(claude.buildCommand({ role: 'critic', brief: 'B', model: 'c', permissionMode: 'plan', env }).args).toEqual([
      '-p', '--output-format', 'json', '--permission-mode', 'plan', '--model', 'c',
    ]);
    const plan = claude.buildCommand({ role: 'plan', brief: 'B', env });
    expect(plan).toEqual({ bin: 'claude', args: ['-p', '--output-format', 'json'], input: 'B' });
  });

  it('keeps the MANDREL_LOOP_CLAUDE_BIN hook', () => {
    expect(claude.binFor({ MANDREL_LOOP_CLAUDE_BIN: '/x/claude' })).toBe('/x/claude');
  });

  it('parses {text, costUsd} as before', () => {
    expect(claude.parseResult('{"type":"result","result":"hi","total_cost_usd":0.25}')).toEqual({ text: 'hi', costUsd: 0.25 });
    expect(claude.parseResult('[{"type":"system"},{"type":"result","result":"hi"}]')).toEqual({ text: 'hi', costUsd: null });
    expect(claude.parseResult('plain')).toEqual({ text: 'plain', costUsd: null });
  });

  it('config defaults every role to claude', () => {
    const c = load({});
    expect([c.plan.agent, c.worker.agent, c.critic.agent]).toEqual(['claude', 'claude', 'claude']);
  });
});

describe('agent registry', () => {
  it('an unknown agent name fails config load listing the known adapters', () => {
    for (const key of ['worker', 'critic', 'plan']) {
      const cfg = { [key]: { agent: 'nope' } };
      expect(() => load(cfg)).toThrow(ConfigError);
      expect(() => load(cfg)).toThrow(new RegExp(`${key}\\.agent: unknown agent "nope" \\(known adapters: claude, amp\\)`));
    }
    registerAgent(fakeAdapter);
    expect(agentNames()).toEqual(['claude', 'amp', FAKE_NAME]);
    expect(() => load({ worker: { agent: 'nope' } })).toThrow(/known adapters: claude, amp, fakeagent/);
  });

  it('a registered fake adapter runs the worker when worker.agent names it', async () => {
    registerAgent(fakeAdapter);
    const h = makeHarness('#!/usr/bin/env node\nprocess.stderr.write("claude must not run");process.exit(9);\n');
    const fake = join(h.bin, 'fakeagent-bin');
    writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
fs.writeFileSync(${JSON.stringify(join(h.root, 'argv.json'))}, JSON.stringify({ argv: process.argv.slice(2), stdin: fs.readFileSync(0, 'utf8') }));
fs.writeFileSync('w.txt', 'x');
execFileSync('git', ['add', '-A']);
execFileSync('git', ['-c', 'user.email=f@x', '-c', 'user.name=F', 'commit', '-q', '-m', 'w']);
process.stdout.write('FAKE-RESULT done cost=${FAKE_COST}\\n');
`,
    );
    chmodSync(fake, 0o755);
    const config = parseConfig(
      JSON.stringify({ ...base, repos: h.config.repos, workdir: h.config.workdir, models: h.config.models, worker: { agent: FAKE_NAME } }),
      h.root,
    );
    const costs: Array<[string, number | null]> = [];
    const res = await runWorker(TASK_ID, {
      board: h.board,
      config,
      env: { ...h.env, FAKEAGENT_BIN: fake },
      onCost: (role, _id, usd) => void costs.push([role, usd]),
    });
    expect(res?.outcome).toBe('built');
    const got = JSON.parse(readFileSync(join(h.root, 'argv.json'), 'utf8')) as { argv: string[]; stdin: string };
    expect(got.argv).toEqual(['run', '--as=worker', '--m=w-model']);
    expect(got.stdin).toContain('Add the Widget!');
    expect(costs).toEqual([['worker', FAKE_COST]]);
  });

  it('plan.agent selects the adapter that runs and parses the planner', () => {
    registerAgent(fakeAdapter);
    const h = makeHarness('');
    const fake = join(h.bin, 'fakeplan');
    writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\necho "FAKE-RESULT []" | sed "s/\\$/ cost=1.5/"\n');
    chmodSync(fake, 0o755);
    const seen: Array<number | null> = [];
    const text = claudeRunner({ FAKEAGENT_BIN: fake }, (_r, _i, usd) => void seen.push(usd), FAKE_NAME)('prompt');
    expect(text).toBe('[]');
    expect(seen).toEqual([1.5]);
  });
});

describe('critic differs from worker by (agent, model)', () => {
  const REFUSED = /same agent and model/;
  const cfg = (w: string, c: string, wa = 'claude', ca = 'claude') => ({
    models: { worker: w, critic: c },
    worker: { agent: wa },
    critic: { agent: ca },
  });

  it('refuses same agent + same model', () => {
    expect(() => load(cfg('m', 'm'))).toThrow(REFUSED);
  });
  it('passes same agent + different model', () => {
    expect(load(cfg('m1', 'm2')).critic.agent).toBe('claude');
  });
  it('passes different agents with the same model string', () => {
    registerAgent(fakeAdapter);
    const c = load(cfg('m', 'm', 'claude', FAKE_NAME));
    expect([c.worker.agent, c.critic.agent]).toEqual(['claude', FAKE_NAME]);
    expect(() => load(cfg('m', 'm', FAKE_NAME, FAKE_NAME))).toThrow(REFUSED);
  });
  it('refuses two aliases the adapter resolves to one model', () => {
    expect(() => load(cfg('opus', 'claude-opus-5-5'))).toThrow(REFUSED);
    expect(load(cfg('opus', 'sonnet')).models.critic).toBe('sonnet');
  });
  it('allowSameModel still permits it', () => {
    expect(load({ ...cfg('m', 'm'), critic: { agent: 'claude', allowSameModel: true } }).critic.allowSameModel).toBe(true);
  });
});
