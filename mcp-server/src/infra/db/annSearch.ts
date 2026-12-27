/**
 * The ONE place `ivfflat.probes` is set for an approximate-nearest-neighbour (ANN) query
 * (PLAN-v2 W1.7b).
 *
 * WHY THIS REPLACES THE POOL 'connect' HOOK
 * -----------------------------------------
 * `config/database.ts` used to run `SET ivfflat.probes = N` from a pool 'connect' listener.
 * That is session-level and fire-and-forget: the listener does not await, so a query can run
 * on the new connection before the SET lands, a failure only logged, and the value is simply
 * LOST behind a transaction-mode pooler (the next transaction may land on a different server
 * connection). `SET LOCAL` inside the ANN query's own transaction has none of those faults:
 * it is applied (awaited) before the caller's queries, it lives exactly as long as the
 * transaction, and it is gone at COMMIT/ROLLBACK, so it can never leak onto a pooled
 * connection that later serves something else.
 *
 * CONTRACT
 *   1. check out ONE client; BEGIN; `SET LOCAL ivfflat.probes = <configured integer>`;
 *   2. run the caller's function with that client (every ANN query must use THAT client —
 *      the setting is invisible to any other connection);
 *   3. COMMIT on return; ROLLBACK on throw (the caller's error is re-thrown unchanged);
 *   4. release the client on EVERY path. If BEGIN/COMMIT/ROLLBACK itself fails the
 *      connection's state is unknown, so it is released with the error, which makes `pg`
 *      destroy it rather than return it to the pool.
 *
 * The probe value comes from `activeEmbedder().indexProbes` — no new setting. SET cannot be
 * parameterized, so the integer is validated here and inlined.
 *
 * A query that is DELIBERATELY exact (never meant to use the ivfflat index) does not use this
 * helper; it is named, with its reason, in `config/annExemptions.ts`, and
 * `annSearchCoverage.contract.test.ts` goes RED for any file that holds a pgvector distance
 * operator and is neither.
 */
import type { Pool, PoolClient } from 'pg';
import { db } from '../../config/database.js';
import { activeEmbedder } from '../../config/embeddingConfig.js';
import { logger } from '../../utils/logger.js';

/** pgvector's documented range for ivfflat.probes (GUC min/max). */
export const IVFFLAT_PROBES_MIN = 1;
export const IVFFLAT_PROBES_MAX = 32768;

export interface AnnSearchOptions {
  /** Pool to check the client out of. Defaults to the shared guarded pool. */
  pool?: Pool;
  /** Override the probe count (tests). Defaults to `activeEmbedder().indexProbes`. */
  probes?: number;
}

/** Validate a probe count: SET LOCAL cannot be parameterized, so an invalid value must never reach SQL. */
export function assertValidProbes(probes: unknown): number {
  if (typeof probes !== 'number' || !Number.isInteger(probes) || probes < IVFFLAT_PROBES_MIN || probes > IVFFLAT_PROBES_MAX) {
    throw new Error(
      `ivfflat.probes must be an integer in [${IVFFLAT_PROBES_MIN}, ${IVFFLAT_PROBES_MAX}]; got ${String(probes)}`
    );
  }
  return probes;
}

/**
 * Run `fn` on one client, inside one transaction, with `ivfflat.probes` set LOCAL to it.
 * Resolves to `fn`'s result. See the module doc for the contract.
 */
export async function withAnnSearchTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  opts: AnnSearchOptions = {}
): Promise<T> {
  const probes = assertValidProbes(opts.probes ?? activeEmbedder().indexProbes);
  const pool = opts.pool ?? db;
  const client = await pool.connect();
  // `broken` is set when the transaction state is unknown; the client is then destroyed.
  let broken: Error | undefined;
  try {
    try {
      await client.query('BEGIN');
    } catch (beginErr) {
      // BEGIN failing leaves the connection in an unknown state: destroy it, never re-pool it.
      broken = beginErr instanceof Error ? beginErr : new Error(String(beginErr));
      throw beginErr;
    }
    try {
      await client.query(`SET LOCAL ivfflat.probes = ${probes}`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
        logger.warn('⚠️  ROLLBACK failed after an ANN search error; destroying the connection', {
          metadata: { err: broken.message },
        });
      }
      throw err;
    }
  } finally {
    client.release(broken);
  }
}
