/**
 * The pool-inside-unit-of-work detector.
 *
 * A unit of work (unitOfWork.ts) owns ONE connection. Taking another from the process pool
 * while it is open — `db.query(...)` or `db.connect()` — can self-deadlock the pool once
 * enough units of work are open at once, and its writes are NOT part of the unit's
 * transaction. `unitOfWork.run` opens an AsyncLocalStorage scope around the callback; this
 * module counts (and logs, with a stack) every use of a pool that was instrumented with
 * `guardPoolScope` while that scope is open, or refuses it with MANDREL_UOW_POOL_GUARD=throw.
 *
 * WHAT COUNTS: `query` and the promise form of `connect` on the instrumented pool, issued
 * from inside the scope's async context. NOT counted: the handle's own queries (they go to
 * the unit's checked-out client, not the pool), a pool call from an async chain that began
 * before `run` (AsyncLocalStorage keeps that chain outside the scope), and the callback form
 * of `connect` (pg's own Pool.query uses it internally, so counting it would count one
 * `db.query` twice).
 *
 * LAYERING: imports only config/ and utils/ — config/database.ts installs it with no cycle.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool } from 'pg';
import { uowPoolGuardConfig } from '../../config/uowPoolGuardConfig.js';
import { logger } from '../../utils/logger.js';

const scopeStore = new AsyncLocalStorage<{ readonly open: true }>();

let poolInsideCount = 0;

/** How many times the instrumented pool was used inside a unit of work since process start. */
export function poolInsideUnitOfWorkCount(): number {
  return poolInsideCount;
}

/** Is the caller's async context inside an open unit of work? */
export function inUnitOfWorkScope(): boolean {
  return scopeStore.getStore() !== undefined;
}

/** Run `fn` with the unit-of-work scope open. Used by unitOfWork.run. */
export function runInUnitOfWorkScope<T>(fn: () => T): T {
  return scopeStore.run({ open: true }, fn);
}

/** Thrown, as a rejection, when MANDREL_UOW_POOL_GUARD=throw refuses a pool use. */
export class PoolInsideUnitOfWorkError extends Error {
  constructor(readonly operation: 'query' | 'connect') {
    super(
      `process pool ${operation}() used inside a unit of work (MANDREL_UOW_POOL_GUARD=throw): ` +
        'use the unit-of-work handle, which owns the connection'
    );
    this.name = 'PoolInsideUnitOfWorkError';
  }
}

/** Returns an error to reject with when the use is refused, otherwise undefined. */
function detect(operation: 'query' | 'connect'): PoolInsideUnitOfWorkError | undefined {
  if (!inUnitOfWorkScope()) return undefined;
  const mode = uowPoolGuardConfig.mode;
  const err = new PoolInsideUnitOfWorkError(operation);
  if (mode === 'throw') return err;
  poolInsideCount += 1;
  logger.warn('⚠️  process pool used inside a unit of work', {
    metadata: { operation, mode, stack: err.stack },
  });
  return undefined;
}

/**
 * Install the detector on `pool` (idempotent). Call it on the pool AFTER any other wrapper,
 * so it sees the call first.
 */
export function guardPoolScope<T extends Pool>(pool: T): T {
  const target = pool as unknown as Record<string, unknown>;
  if (target.__mandrelPoolScopeGuarded === true) return pool;
  const originalQuery = pool.query.bind(pool) as (...a: unknown[]) => unknown;
  const originalConnect = pool.connect.bind(pool) as (...a: unknown[]) => unknown;

  target.query = function scopedQuery(...args: unknown[]) {
    const refused = detect('query');
    if (refused) {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') {
        (cb as (e: Error) => void)(refused);
        return undefined;
      }
      return Promise.reject(refused);
    }
    return originalQuery(...args);
  };
  target.connect = function scopedConnect(...args: unknown[]) {
    // The callback form is pg's internal path for Pool.query: not a separate use.
    if (typeof args[0] !== 'function') {
      const refused = detect('connect');
      if (refused) return Promise.reject(refused);
    }
    return originalConnect(...args);
  };
  target.__mandrelPoolScopeGuarded = true;
  return pool;
}
