/**
 * Pool health reporting for the ONE database pool the process uses (`db` in
 * config/database.ts).
 *
 * `/readyz` and `/health/database` publish what these two functions return, so the numbers
 * describe the pool every tool query runs through, and the readiness `SELECT 1` is taken
 * from that same pool. Nothing here opens a connection of its own.
 *
 * CONTRACT
 *   - `poolStats(pool)`: a synchronous snapshot of the pool's counters. Utilization is
 *     checked-out connections (total − idle) over the pool's configured MAX, not over the
 *     connections currently open: a pool that has grown to 4 of 20 is 20% used, not 100%.
 *   - `poolHealthCheck(pool)`: `healthy` means `SELECT 1` through the pool succeeded. A
 *     failure is logged with its SQLSTATE (53300 is the host being out of client slots,
 *     which a readiness timeout would otherwise hide) and is returned as `healthy: false`,
 *     never thrown, so the readiness route always has an answer to serve.
 *
 * Both default to `db`; the parameter exists so a test can hand in a fake pool.
 */
import type { Pool } from 'pg';
import { db } from '../../config/database.js';
import { logger } from '../../utils/logger.js';

/** Utilization (percent) above which the pool is reported `degraded`. */
export const POOL_DEGRADED_UTILIZATION_PCT = 70;
/** Utilization (percent) above which the pool is reported `unhealthy`. */
export const POOL_UNHEALTHY_UTILIZATION_PCT = 90;
/** node-postgres' own default `max`, used only when the pool carries no usable one. */
export const PG_DEFAULT_POOL_MAX = 10;

export type PoolHealthStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface PoolStats {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  /** Connections checked out right now (total − idle). */
  activeQueries: number;
  /** Percent of the pool's max that is checked out, 0–100. */
  poolUtilization: number;
  healthStatus: PoolHealthStatus;
}

export interface PoolHealth {
  healthy: boolean;
  details: PoolStats;
}

function poolMax(pool: Pool): number {
  const max = pool.options?.max;
  return typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : PG_DEFAULT_POOL_MAX;
}

export function poolStats(pool: Pool = db): PoolStats {
  const totalCount = pool.totalCount;
  const idleCount = pool.idleCount;
  const waitingCount = pool.waitingCount;
  const activeQueries = Math.max(0, totalCount - idleCount);
  const poolUtilization = (activeQueries / poolMax(pool)) * 100;

  let healthStatus: PoolHealthStatus = 'healthy';
  if (poolUtilization > POOL_UNHEALTHY_UTILIZATION_PCT) {
    healthStatus = 'unhealthy';
  } else if (poolUtilization > POOL_DEGRADED_UTILIZATION_PCT) {
    healthStatus = 'degraded';
  }

  return { totalCount, idleCount, waitingCount, activeQueries, poolUtilization, healthStatus };
}

export async function poolHealthCheck(pool: Pool = db): Promise<PoolHealth> {
  try {
    await pool.query('SELECT 1');
    return { healthy: true, details: poolStats(pool) };
  } catch (error) {
    const err = error as Error & { code?: string };
    logger.warn('⚠️  Database pool health check FAILED', {
      metadata: { error: err?.message, code: err?.code },
    });
    return { healthy: false, details: poolStats(pool) };
  }
}
