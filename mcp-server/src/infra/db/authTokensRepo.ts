/**
 * authTokensRepo — the one SQL home for the auth_tokens reaper.
 *
 * Every dashboard login inserts a 24h auth_tokens row; nothing else deletes it. A row whose
 * expires_at is in the past can no longer authenticate anything (validateSession refuses it),
 * so deleting it past a grace period is safe. `invalidated_at` is deliberately NOT consulted:
 * a logged-out (invalidated) row is reaped on the same expiry clock as any other.
 */

import type { Pool } from 'pg';

/**
 * Delete auth_tokens rows whose expires_at is older than now() minus `graceHours`.
 * Returns the number of rows deleted.
 */
export async function deleteExpiredAuthTokens(
  pool: Pick<Pool, 'query'>,
  graceHours: number,
): Promise<number> {
  const res = await pool.query(
    `DELETE FROM auth_tokens WHERE expires_at < now() - make_interval(hours => $1::int)`,
    [graceHours],
  );
  return res.rowCount ?? 0;
}
