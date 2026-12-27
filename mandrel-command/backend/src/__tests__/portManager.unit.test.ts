/**
 * Pins how the backend resolves its listening port (utils/portManager.assignPort):
 * MANDREL_<SVC>_PORT, then the deprecated AIDIS_<SVC>_PORT alias, then PORT, then the
 * caller's preferred port, then the per-service default. '0' means "let the OS choose".
 *
 * Run alone:  npx jest src/__tests__/portManager.unit.test.ts
 */

jest.mock('../config/logger', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from '../config/logger';
import { portManager } from '../utils/portManager';

const SERVICE = 'mandrel-command-dev';
const NAMES = ['MANDREL_MANDREL_COMMAND_DEV_PORT', 'AIDIS_MANDREL_COMMAND_DEV_PORT', 'PORT'];

describe('portManager.assignPort', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const n of NAMES) {
      saved[n] = process.env[n];
      delete process.env[n];
    }
    (logger.warn as jest.Mock).mockClear();
  });

  afterEach(() => {
    for (const n of NAMES) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  });

  it('uses MANDREL_<SVC>_PORT with no deprecation warning', async () => {
    process.env.MANDREL_MANDREL_COMMAND_DEV_PORT = '18201';
    expect(await portManager.assignPort(SERVICE)).toBe(18201);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('uses the AIDIS_<SVC>_PORT alias when only it is set, warning once', async () => {
    process.env.AIDIS_MANDREL_COMMAND_DEV_PORT = '18202';
    expect(await portManager.assignPort(SERVICE)).toBe(18202);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('prefers MANDREL_<SVC>_PORT over the alias and over PORT', async () => {
    process.env.MANDREL_MANDREL_COMMAND_DEV_PORT = '18203';
    process.env.AIDIS_MANDREL_COMMAND_DEV_PORT = '18204';
    process.env.PORT = '18205';
    expect(await portManager.assignPort(SERVICE)).toBe(18203);
  });

  it('returns 0 (dynamic) when the service variable is "0"', async () => {
    process.env.MANDREL_MANDREL_COMMAND_DEV_PORT = '0';
    process.env.PORT = '18206';
    expect(await portManager.assignPort(SERVICE, 5999)).toBe(0);
  });

  it('falls back to PORT, and PORT=0 is dynamic', async () => {
    process.env.PORT = '18207';
    expect(await portManager.assignPort(SERVICE, 5999)).toBe(18207);
    process.env.PORT = '0';
    expect(await portManager.assignPort(SERVICE, 5999)).toBe(0);
  });

  it('ignores a non-numeric value and moves on down the chain', async () => {
    process.env.MANDREL_MANDREL_COMMAND_DEV_PORT = 'nope';
    expect(await portManager.assignPort(SERVICE, 5999)).toBe(5999);
  });

  it('uses config.port as the preferred port when no env sets one', async () => {
    expect(await portManager.assignPort(SERVICE, 5999)).toBe(5999);
  });

  it('lets PORT outrank config.port', async () => {
    process.env.PORT = '18208';
    expect(await portManager.assignPort(SERVICE, 5999)).toBe(18208);
  });

  it('uses the per-service default when nothing else is given', async () => {
    expect(await portManager.assignPort('mandrel-command-dev')).toBe(5000); // reserved-port-ok: asserts a returned default, binds nothing
    expect(await portManager.assignPort('mandrel-command-prod')).toBe(5001);
    expect(await portManager.assignPort('mandrel-mcp')).toBe(8080); // reserved-port-ok: asserts a returned default, binds nothing
    expect(await portManager.assignPort('unknown-service')).toBe(5000); // reserved-port-ok: asserts a returned default, binds nothing
  });
});
