/**
 * The auth_tokens sweep, against the real migrated lane DB (the real AuthTokenSweeper + the real DELETE; nothing mocked).
 * Seeds ONE principals row and FOUR auth_tokens rows for it, runs one sweep with the default
 * 24 h grace and asserts, from the DB itself:
 *   - expired 25 h ago                      -> DELETED
 *   - expired 1 h ago (inside the grace)    -> kept
 *   - unexpired                             -> kept
 *   - unexpired with invalidated_at set     -> kept
 * and the sweep reports exactly 1 row deleted. The test removes its own rows.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '../config/database.js';
import { DASHBOARD_AUTH_CONFIG } from '../config/dashboardAuthConfig.js';
import { AuthTokenSweeper } from '../services/authTokenSweeper.js';

const STAMP = Date.now();
let userId = '';
const ids = {
  expired25h: randomUUID(),
  expired1h: randomUUID(),
  live: randomUUID(),
  liveInvalidated: randomUUID(),
};

async function seedToken(tokenId: string, expiresExpr: string, invalidated: boolean): Promise<void> {
  await db.query(
    `INSERT INTO auth_tokens (user_id, token_id, expires_at, invalidated_at)
     VALUES ($1, $2, ${expiresExpr}, ${invalidated ? 'now()' : 'NULL'})`,
    [userId, tokenId],
  );
}

describe('AuthTokenSweeper against the lane DB', () => {
  beforeAll(async () => {
    const u = await db.query(
      `INSERT INTO principals (username, email, password_hash)
       VALUES ($1, $2, 'x') RETURNING id`,
      [`tsweep_${STAMP}`.slice(0, 50), `tsweep_${STAMP}@example.invalid`],
    );
    userId = u.rows[0].id;
    await seedToken(ids.expired25h, `now() - interval '25 hours'`, false);
    await seedToken(ids.expired1h, `now() - interval '1 hour'`, false);
    await seedToken(ids.live, `now() + interval '23 hours'`, false);
    await seedToken(ids.liveInvalidated, `now() + interval '23 hours'`, true);
  });

  afterAll(async () => {
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
  });

  test('default grace is 24 h', () => {
    expect(DASHBOARD_AUTH_CONFIG.tokenSweepGraceHours).toBe(24);
  });

  test('one sweep deletes only the row expired beyond the grace and reports 1', async () => {
    const result = await AuthTokenSweeper.runOnce(db);
    // The lane DB may hold other expired rows from other tests; ours is exactly one of them.
    expect(result.skipped).toBe(false);
    expect(result.deleted).toBeGreaterThanOrEqual(1);

    const left = await db.query(
      'SELECT token_id FROM auth_tokens WHERE user_id = $1 ORDER BY token_id',
      [userId],
    );
    const remaining = left.rows.map((r) => r.token_id as string).sort();
    expect(remaining).toEqual([ids.expired1h, ids.live, ids.liveInvalidated].sort());
    expect(remaining).not.toContain(ids.expired25h);
  });

  test('the sweep reports exactly 1 deleted when only our row qualifies', async () => {
    // Re-seed one 25 h row, and clear any other qualifying rows first so the count is exact.
    await db.query(`DELETE FROM auth_tokens WHERE expires_at < now() - interval '24 hours'`);
    const again = randomUUID();
    await seedToken(again, `now() - interval '25 hours'`, false);
    const result = await AuthTokenSweeper.runOnce(db);
    expect(result).toEqual({ skipped: false, deleted: 1 });
    const gone = await db.query('SELECT 1 FROM auth_tokens WHERE token_id = $1', [again]);
    expect(gone.rowCount).toBe(0);
  });
});
