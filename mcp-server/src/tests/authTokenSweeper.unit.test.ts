/**
 * AuthTokenSweeper lifecycle, no DB.
 *  - start() schedules the sweep and runs it IMMEDIATELY, with OAuth disabled (it must not need OAuth)
 *  - with the enabled setting false, start() schedules nothing and issues no DELETE
 *  - a second runOnce while one is in flight returns skipped
 *  - a sweep whose query throws is logged and the timer stays scheduled
 *  - the grace and interval come from DASHBOARD_AUTH_CONFIG
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const repo = vi.hoisted(() => ({ deleteExpiredAuthTokens: vi.fn() }));
vi.mock('../infra/db/authTokensRepo.js', () => repo);
vi.mock('../config/database.js', () => ({ db: { query: vi.fn() } }));
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { AuthTokenSweeper } from '../services/authTokenSweeper.js';
import { DASHBOARD_AUTH_CONFIG } from '../config/dashboardAuthConfig.js';
import { BETTER_AUTH_CONFIG } from '../config/betterAuthConfig.js';
import { logger } from '../utils/logger.js';

const pool = { query: vi.fn() } as never;
const flush = () => new Promise((r) => setImmediate(r));

describe('AuthTokenSweeper', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    repo.deleteExpiredAuthTokens.mockReset().mockResolvedValue(0);
    vi.mocked(logger.error).mockClear();
    DASHBOARD_AUTH_CONFIG.tokenSweepEnabled = true;
  });
  afterEach(() => {
    AuthTokenSweeper.stop();
    vi.useRealTimers();
  });

  test('OAuth is off in this test, and start() still runs the sweep with the configured grace', async () => {
    expect(BETTER_AUTH_CONFIG.enabled).toBe(false);
    AuthTokenSweeper.start(pool);
    await flush();
    expect(repo.deleteExpiredAuthTokens).toHaveBeenCalledTimes(1);
    expect(repo.deleteExpiredAuthTokens).toHaveBeenCalledWith(pool, DASHBOARD_AUTH_CONFIG.tokenSweepGraceHours);
  });

  test('start() schedules the periodic sweep at the configured interval', async () => {
    AuthTokenSweeper.start(pool);
    await flush();
    repo.deleteExpiredAuthTokens.mockClear();
    await vi.advanceTimersByTimeAsync(DASHBOARD_AUTH_CONFIG.tokenSweepIntervalMinutes * 60_000);
    expect(repo.deleteExpiredAuthTokens).toHaveBeenCalledTimes(1);
  });

  test('with the enabled setting false, start() schedules nothing and issues no DELETE', async () => {
    DASHBOARD_AUTH_CONFIG.tokenSweepEnabled = false;
    AuthTokenSweeper.start(pool);
    await flush();
    await vi.advanceTimersByTimeAsync(DASHBOARD_AUTH_CONFIG.tokenSweepIntervalMinutes * 60_000 * 3);
    expect(repo.deleteExpiredAuthTokens).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a second runOnce while one is in flight returns skipped', async () => {
    let release!: (n: number) => void;
    repo.deleteExpiredAuthTokens.mockReturnValueOnce(new Promise<number>((r) => (release = r)));
    const first = AuthTokenSweeper.runOnce(pool);
    const second = await AuthTokenSweeper.runOnce(pool);
    expect(second).toEqual({ skipped: true, deleted: 0 });
    release(3);
    expect(await first).toEqual({ skipped: false, deleted: 3 });
    expect(repo.deleteExpiredAuthTokens).toHaveBeenCalledTimes(1);
  });

  test('a sweep whose query throws is logged and the timer stays scheduled', async () => {
    repo.deleteExpiredAuthTokens.mockRejectedValue(new Error('db down'));
    AuthTokenSweeper.start(pool);
    await flush();
    expect(logger.error).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    repo.deleteExpiredAuthTokens.mockClear().mockResolvedValue(2);
    await vi.advanceTimersByTimeAsync(DASHBOARD_AUTH_CONFIG.tokenSweepIntervalMinutes * 60_000);
    expect(repo.deleteExpiredAuthTokens).toHaveBeenCalledTimes(1);
    // the single-flight flag was cleared by the failure, so the next tick ran
  });
});
