/**
 * PRINCIPAL STATE SWEEP (W3.2 punch 15): deletes 'transport' principal_project_state rows older
 * than TRANSPORT_STATE_SWEEP_AGE_SEC. Those rows are keyed by a connection id the gateway mints
 * anew on every reconnect, so nothing else ever removes them. 'declared' and 'handle' rows are
 * never touched.
 *
 * Shape mirrors authTokenSweeper.ts: unref'd interval, single-flight with the flag cleared in
 * `finally`, fail-safe (an error is logged and the timer keeps ticking).
 */
import type { Pool } from 'pg';
import { db } from '../config/database.js';
import { logger } from '../utils/logger.js';
import {
  TRANSPORT_KEY_KIND,
  TRANSPORT_STATE_SWEEP_AGE_SEC,
  TRANSPORT_STATE_SWEEP_INTERVAL_MS,
} from '../config/scopeResolutionConfig.js';
import { deleteStaleTransportState } from '../repos/principalProjectStateRepo.js';

export class PrincipalStateSweeper {
  private static intervalId: NodeJS.Timeout | null = null;
  private static isSweeping = false;
  private static isRunning = false;

  static start(pool: Pool = db): void {
    if (this.isRunning) {
      logger.warn('⚠️  Principal state sweep already running');
      return;
    }
    logger.info(
      `🧹 Starting principal state sweep — every ${TRANSPORT_STATE_SWEEP_INTERVAL_MS / 60000} min, ` +
        `transport rows older than ${TRANSPORT_STATE_SWEEP_AGE_SEC / 3600} h.`,
    );
    this.runOnce(pool).catch((error) => logger.error('❌ Initial principal state sweep failed', error as Error));
    this.intervalId = setInterval(() => {
      this.runOnce(pool).catch((error) => logger.error('❌ Periodic principal state sweep failed', error as Error));
    }, TRANSPORT_STATE_SWEEP_INTERVAL_MS);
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
      const deleted = await deleteStaleTransportState(pool, TRANSPORT_KEY_KIND, TRANSPORT_STATE_SWEEP_AGE_SEC);
      if (deleted > 0) logger.info(`🧹 Principal state sweep deleted ${deleted} stale transport row(s).`);
      return { skipped: false, deleted };
    } finally {
      this.isSweeping = false;
    }
  }
}
