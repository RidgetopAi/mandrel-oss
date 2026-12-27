/**
 * CONTRACT: a graceful SIGTERM shutdown, through the real BackgroundServices
 * startAll()/stopAll() pair, writes the partial call-summary window as exactly ONE line
 * (partial true) BEFORE the process exits 0. Observable only in a separate process.
 *
 * The child's environment is built explicitly (no reachable database, JSON logs, file logging
 * off), so the result does not depend on the invoking shell. A crash or SIGKILL cannot flush
 * and is deliberately not asserted here.
 */
import { describe, expect, test } from 'vitest';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

import { nodeModulesBin } from './helpers/nodeModulesPath.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TSX = nodeModulesBin('tsx');
const CHILD = path.join(HERE, 'fixtures', 'callSummaryShutdownChild.ts');

const READY_TIMEOUT_MS = 60_000;
const EXIT_TIMEOUT_MS = 30_000;

/** Explicit child env: only what the process needs to launch, plus the test's own settings. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'test',
    MANDREL_LOG_FORMAT: 'json',
    AIDIS_LOG_FILE: 'false',
    AIDIS_LOG_CONSOLE: 'true',
    AIDIS_LOG_LEVEL: 'info',
    // no reachable database
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: '1',
    DATABASE_NAME: 'callsummary_no_such_db',
    DATABASE_USER: 'nobody',
    DATABASE_PASSWORD: 'unused',
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return env;
}

describe('graceful shutdown flushes the call-summary partial window', () => {
  test('SIGTERM -> exactly one partial call-summary line (calls 3) before the exit marker, exit 0', async () => {
    const child = spawn(TSX, [CHILD], { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on('exit', (code, signal) => resolve({ code, signal })),
    );

    const readyBy = Date.now() + READY_TIMEOUT_MS;
    while (!stdout.includes('CHILD_READY')) {
      if (Date.now() > readyBy || child.exitCode !== null) {
        child.kill('SIGKILL');
        throw new Error(`child never became ready.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    child.kill('SIGTERM');
    const killer = setTimeout(() => child.kill('SIGKILL'), EXIT_TIMEOUT_MS);
    const { code, signal } = await exited;
    clearTimeout(killer);

    const out = stdout.split('\n');
    const summaryIdx = out
      .map((l, i) => (l.includes('"message":"call-summary"') ? i : -1))
      .filter((i) => i >= 0);
    expect(summaryIdx, `stdout:\n${stdout}\nstderr:\n${stderr}`).toHaveLength(1);

    const entry = JSON.parse(out[summaryIdx[0]]);
    expect(entry.metadata.partial).toBe(true);
    expect(entry.metadata.calls).toBe(3);

    const markerIdx = out.findIndex((l) => l.includes('CHILD_EXIT_MARKER'));
    expect(markerIdx).toBeGreaterThan(summaryIdx[0]);
    expect(signal).toBeNull();
    expect(code).toBe(0);
  }, 120_000);
});
