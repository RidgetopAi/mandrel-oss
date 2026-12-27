/**
 * MANDREL_DASHBOARD_SESSION_SWEEP_ENABLED is read through the same envBool helper as its sibling
 * sweep settings, so the settings reference lists it and the drift test covers it. DB-free: each
 * case re-imports the config module with the variable stubbed or cleared. Expected values are
 * literals, not derived from the code under test.
 *
 * Run alone:  npx vitest run src/tests/dashboardSessionSweepConfig.unit.test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NAME = 'MANDREL_DASHBOARD_SESSION_SWEEP_ENABLED';
const REFERENCE = path.resolve(__dirname, '../../../docs/reference/configuration.md');

async function sweepEnabledWhen(value: string | undefined): Promise<boolean> {
  vi.resetModules();
  if (value === undefined) vi.stubEnv(NAME, undefined as unknown as string);
  else vi.stubEnv(NAME, value);
  if (value === undefined) delete process.env[NAME];
  const mod = await import('../config/dashboardAuthConfig.js');
  return mod.DASHBOARD_AUTH_CONFIG.sessionSweepEnabled;
}

describe('dashboard session sweep enabled flag', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const ON: Array<[string, string | undefined]> = [
    ['unset', undefined],
    ['empty', ''],
    ['true', 'true'],
    ['1', '1'],
    ['yes', 'yes'],
    ['on', 'on'],
    [' TRUE ', ' TRUE '],
    ['maybe', 'maybe'],
  ];
  const OFF: Array<[string, string]> = [
    ['false', 'false'],
    ['0', '0'],
    ['no', 'no'],
    ['off', 'off'],
    [' OFF ', ' OFF '],
    ['False', 'False'],
  ];

  it.each(ON)('is true for %s', async (_label, value) => {
    expect(await sweepEnabledWhen(value)).toBe(true);
  });

  it.each(OFF)('is false for %s', async (_label, value) => {
    expect(await sweepEnabledWhen(value)).toBe(false);
  });

  it('is documented in the committed settings reference as boolean, default true', () => {
    const rows = fs
      .readFileSync(REFERENCE, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith(`| \`${NAME}\` |`));
    expect(rows).toHaveLength(1);
    const cells = rows[0].split('|').map((c) => c.trim());
    expect(cells[2]).toBe('boolean');
    expect(cells[3]).toBe('`true`');
  });
});
