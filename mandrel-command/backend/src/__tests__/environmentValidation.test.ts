/**
 * Env-validation failure must be visible in production.
 *
 * In production the winston logger has NO console transport (file transports only, and they
 * flush asynchronously), so a failed dotenv-safe validation followed by process.exit(1) left
 * the container exiting 1 with an empty log. config/environment.ts now writes ONE line to
 * stderr synchronously, naming the missing KEYS (never any value), before exiting.
 *
 * Each case runs the real module in a CHILD process: the behaviour under test is
 * process.exit, which cannot be observed in-process.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import dotenv from 'dotenv';

const backendRoot = path.resolve(__dirname, '../..');
const envModule = path.join(backendRoot, 'src/config/environment.ts');
const examplePath = path.join(backendRoot, '.env.example');
const tsNodeRegister = require.resolve('ts-node/register/transpile-only');

const SENTINEL = 'sentinel-value-must-never-be-logged-7f3a91';
const CONTINUED_MARKER = 'ENV_MODULE_LOADED_AND_CONTINUED';
// A key from .env.example that nothing else in config/environment.ts hard-requires, so
// removing it exercises the validation path in isolation.
const MISSING_KEY = 'MANDREL_AGENT_TOKEN';

const exampleKeys = Object.keys(dotenv.parse(fs.readFileSync(examplePath)));

function runChild(nodeEnv: string, omit: string[]) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-validation-'));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LOG_DIR: logDir };
  for (const key of exampleKeys) {
    if (!omit.includes(key)) env[key] = SENTINEL;
  }
  env.NODE_ENV = nodeEnv;
  const script = `require(${JSON.stringify(tsNodeRegister)});` +
    `require(${JSON.stringify(envModule)});` +
    `process.stdout.write(${JSON.stringify(CONTINUED_MARKER)});`;
  try {
    return spawnSync(process.execPath, ['-e', script], {
      cwd: logDir, // no stray .env to be picked up by dotenv.config()
      env: { ...env, TS_NODE_PROJECT: path.join(backendRoot, 'tsconfig.json') },
      encoding: 'utf8',
      timeout: 60000,
    });
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
}

describe('environment validation failure visibility', () => {
  it('the chosen missing key really is in .env.example', () => {
    expect(exampleKeys).toContain(MISSING_KEY);
  });

  it('production + missing key: exits 1 and stderr names the key, never a value', () => {
    const r = runChild('production', [MISSING_KEY]);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain(CONTINUED_MARKER);
    expect(r.stderr).toContain(MISSING_KEY);
    expect(r.stderr).not.toContain(SENTINEL);
  });

  it('production + every key present: no exit, no validation-failure line', () => {
    const r = runChild('production', []);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(CONTINUED_MARKER);
    expect(r.stderr).not.toContain(MISSING_KEY);
    expect(r.stderr).not.toMatch(/validation failed/i);
    expect(r.stderr).not.toContain(SENTINEL);
  });

  it('non-production + missing key: the process continues', () => {
    const r = runChild('test', [MISSING_KEY]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(CONTINUED_MARKER);
  });
});
