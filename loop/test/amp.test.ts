import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { requireAgent } from '../src/agents/index.js';
import { FakeBoard } from '../src/board/fake.js';
import { run } from '../src/run.js';
import { ConfigError, parseConfig } from '../src/settings.js';
import { runWorker } from '../src/worker.js';
import { makeHarness, TASK_ID } from './support/worker-harness.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amp');
const fixture = (name: string): string => readFileSync(join(FIX, `${name}.jsonl`), 'utf8');
const KEY = ['sgamp', 'fixture', 'key'].join('_');
const amp = requireAgent('amp');

const base = { mandrel: { url: 'http://localhost:8080', project: 'p' } };
const load = (o: Record<string, unknown>) => parseConfig(JSON.stringify({ ...base, ...o }), '/cfg', { home: '/h' });

describe('amp adapter parsing', () => {
  it('a success stream yields the result text and a null cost', () => {
    expect(amp.parseResult(fixture('success'))).toEqual({ text: 'built the widget', costUsd: null });
  });

  it('is_error:true fails even with subtype success', () => {
    const r = amp.parseResult(fixture('is-error'));
    expect(r.error).toContain('success');
    expect(r.error).toContain('credit balance too low');
  });

  it('error_max_turns fails naming the subtype', () => {
    expect(amp.parseResult(fixture('max-turns')).error).toContain('error_max_turns');
  });

  it('a stream with no result line fails with "amp produced no result"', () => {
    expect(amp.parseResult(fixture('no-result')).error).toBe('amp produced no result');
    expect(amp.parseResult('').error).toBe('amp produced no result');
  });

  it('builds `amp -x --stream-json` with the brief on stdin and honours MANDREL_LOOP_AMP_BIN', () => {
    expect(amp.buildCommand({ role: 'worker', brief: 'B', env: {} })).toEqual({ bin: 'amp', args: ['-x', '--stream-json'], input: 'B' });
    expect(amp.binFor({ MANDREL_LOOP_AMP_BIN: '/x/amp' })).toBe('/x/amp');
  });
});

/** A fake amp: records stdin, cwd and AMP_API_KEY presence, commits when asked, then prints a fixture. */
function fakeAmp(h: ReturnType<typeof makeHarness>, fixtureName: string, commit: boolean): string {
  const bin = join(h.bin, 'amp');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
fs.writeFileSync(${JSON.stringify(join(h.root, 'seen.json'))}, JSON.stringify({ argv: process.argv.slice(2), stdin: fs.readFileSync(0, 'utf8'), cwd: process.cwd(), key: process.env.AMP_API_KEY ?? null }));
if (${commit}) {
  fs.writeFileSync('w.txt', 'x');
  execFileSync('git', ['add', '-A']);
  execFileSync('git', ['-c', 'user.email=f@x', '-c', 'user.name=F', 'commit', '-q', '-m', 'w']);
}
process.stdout.write(fs.readFileSync(${JSON.stringify(join(FIX, `${fixtureName}.jsonl`))}, 'utf8'));
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

function ampWorkerConfig(h: ReturnType<typeof makeHarness>) {
  return parseConfig(
    JSON.stringify({ ...base, repos: h.config.repos, workdir: h.config.workdir, models: { critic: 'c-model' }, worker: { agent: 'amp' } }),
    h.root,
  );
}

describe('amp as the worker', () => {
  const dispatch = (fixtureName: string, commit: boolean, envExtra: NodeJS.ProcessEnv = {}) => {
    const h = makeHarness('#!/usr/bin/env node\nprocess.exit(9);\n', {}, envExtra);
    fakeAmp(h, fixtureName, commit);
    return { h, res: runWorker(TASK_ID, { board: h.board, config: ampWorkerConfig(h), env: h.env }) };
  };
  const seen = (h: ReturnType<typeof makeHarness>) => JSON.parse(readFileSync(join(h.root, 'seen.json'), 'utf8')) as { argv: string[]; stdin: string; cwd: string; key: string | null };

  it('feeds the brief on stdin, runs in the punch worktree and passes AMP_API_KEY to the child', async () => {
    const { h, res } = dispatch('success', true, { AMP_API_KEY: KEY });
    expect((await res)?.outcome).toBe('built');
    const s = seen(h);
    expect(s.argv).toEqual(['-x', '--stream-json']);
    expect(s.stdin).toContain('Add the Widget!');
    expect(s.cwd).toContain(join('work', 'worktrees'));
    expect(s.cwd).toContain(TASK_ID.slice(0, 8));
    expect(s.key).toBe(KEY);
  });

  it('does not invent an AMP_API_KEY the parent lacks', async () => {
    const { h, res } = dispatch('success', true);
    await res;
    expect(seen(h).key).toBeNull();
  });

  it('exit 0 with an is_error result is a failed attempt, even though the branch has a commit', async () => {
    const { h, res } = dispatch('is-error', true);
    const r = await res;
    expect(r?.outcome).toBe('failed');
    expect(r?.note).toContain('credit balance too low');
    expect(h.board).toBeInstanceOf(FakeBoard);
  });

  it('error_max_turns fails naming the subtype; no result line fails with "amp produced no result"', async () => {
    expect((await dispatch('max-turns', true).res)?.note).toContain('error_max_turns');
    expect((await dispatch('no-result', true).res)?.note).toContain('amp produced no result');
  });
});

describe('amp config', () => {
  it('a model for an amp role fails config load with the Amp-chooses-by-mode message', () => {
    for (const role of ['worker', 'critic']) {
      const cfg = { [role]: { agent: 'amp' }, models: { worker: 'm-a', critic: 'm-b' } };
      expect(() => load(cfg)).toThrow(ConfigError);
      expect(() => load(cfg)).toThrow(new RegExp(`models\\.${role}: Amp chooses the model by mode`));
    }
  });

  it('worker=amp (no model) with critic=claude loads; claude roles still require a model', () => {
    const c = load({ worker: { agent: 'amp' }, models: { critic: 'opus' } });
    expect([c.worker.agent, c.critic.agent, c.models.worker]).toEqual(['amp', 'claude', undefined]);
    expect(() => load({ worker: { agent: 'amp' }, models: {} })).toThrow(/models\.critic is required for agent "claude"/);
  });

  it('critic != worker passes when the agents differ and refuses amp on both', () => {
    expect(() => load({ worker: { agent: 'amp' }, models: { critic: 'same' } })).not.toThrow();
    expect(() => load({ worker: { agent: 'amp' }, critic: { agent: 'amp' }, models: {} })).toThrow(/same agent and model/);
  });
});

describe('amp doctor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-amp-doctor-'));
  const home = join(dir, 'home');
  mkdirSync(home);
  const file = join(dir, 'mandrel-loop.config.json');
  writeFileSync(file, JSON.stringify({ ...base, worker: { agent: 'amp' }, models: { critic: 'opus' } }));
  const token = ['tok', 'fixture'].join('-');

  async function doctor(env: NodeJS.ProcessEnv, binOnPath: (b: string) => boolean) {
    const lines: string[] = [];
    const push = (l: string) => void lines.push(l);
    const code = await run(['doctor', '--config', file], {
      out: push,
      err: push,
      env: { HOME: home, MANDREL_TOKEN: token, ANTHROPIC_API_KEY: token, GH_TOKEN: token, ...env },
      board: () => new FakeBoard(),
      auth: { uid: () => 1000, ghAuthOk: () => true },
      doctor: { binOnPath },
    });
    return { code, output: lines.join('\n') };
  }

  it('flags a missing amp binary and a missing AMP_API_KEY, naming the variable but no value', async () => {
    const r = await doctor({}, (b) => b !== 'amp');
    expect(r.output).toMatch(/agent-binary failed: worker\.agent is "amp" but amp is not on PATH/);
    expect(r.output).toMatch(/agent-env failed: worker\.agent is "amp" but AMP_API_KEY is not set/);
  });

  it('passes the amp checks when the binary resolves and the key is set', async () => {
    const r = await doctor({ AMP_API_KEY: KEY }, () => true);
    expect(r.output).not.toContain('agent-binary failed');
    expect(r.output).not.toContain('agent-env failed');
    expect(r.output).not.toContain(KEY);
  });
});
