/**
 * AUTH TOKEN SWEEP: deletes expired dashboard sign-in
 * rows from auth_tokens. Every dashboard login inserts a 24h row and nothing else removes it, so
 * the table only grows (prod: ~720 rows/day, ~95k per instance, mostly the authed probe's canary
 * login every 2 minutes, which logs out and so leaves an invalidated row that lives on).
 *
 * Shape mirrors authSessionSweeper.ts: config-driven (DASHBOARD_AUTH_CONFIG), unref'd interval,
 * single-flight with the flag cleared in `finally`, fail-safe (an error is logged and the timer
 * keeps ticking). UNLIKE that sweep it does NOT require OAuth: the Command backend writes
 * auth_tokens on every instance, OAuth or not.
 */

import type { Pool } from 'pg';
import { db } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { DASHBOARD_AUTH_CONFIG } from '../config/dashboardAuthConfig.js';
import { deleteExpiredAuthTokens } from '../infra/db/authTokensRepo.js';

export class AuthTokenSweeper {
  private static intervalId: NodeJS.Timeout | null = null;
  private static isSweeping = false;
  private static isRunning = false;

  static start(pool: Pool = db): void {
    if (!DASHBOARD_AUTH_CONFIG.tokenSweepEnabled) {
      logger.info('💤 Auth token sweep DISABLED (MANDREL_DASHBOARD_TOKEN_SWEEP_ENABLED=false) — not started.');
      return;
    }
    if (this.isRunning) {
      logger.warn('⚠️  Auth token sweep already running');
      return;
    }
    const intervalMs = DASHBOARD_AUTH_CONFIG.tokenSweepIntervalMinutes * 60 * 1000;
    logger.info(
      `🧹 Starting auth token sweep — every ${DASHBOARD_AUTH_CONFIG.tokenSweepIntervalMinutes} min, ` +
        `grace ${DASHBOARD_AUTH_CONFIG.tokenSweepGraceHours} h.`,
    );
    this.runOnce(pool).catch((error) => logger.error('❌ Initial auth token sweep failed', error as Error));
    this.intervalId = setInterval(() => {
      this.runOnce(pool).catch((error) => logger.error('❌ Periodic auth token sweep failed', error as Error));
    }, intervalMs);
    if (typeof this.intervalId.unref === 'function') this.intervalId.unref();
    this.isRunning = true;
  }

  static stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.isRunning = false;
  }

  /** One single-flight sweep; `skipped` when one is already in flight. */
  static async runOnce(pool: Pool = db): Promise<{ skipped: boolean; deleted: number }> {
    if (this.isSweeping) return { skipped: true, deleted: 0 };
    this.isSweeping = true;
    try {
      const deleted = await deleteExpiredAuthTokens(pool, DASHBOARD_AUTH_CONFIG.tokenSweepGraceHours);
      if (deleted > 0) logger.info(`🧹 Auth token sweep deleted ${deleted} expired token row(s).`);
      return { skipped: false, deleted };
    } finally {
      this.isSweeping = false;
    }
  }
}
