/**
 * Session stats period-filter contract test
 *
 * WHAT THIS PROVES (drives REAL Postgres — the disposable migrated CI DB):
 *
 *  GET /api/v2/sessions/stats?period=week with NO projectId used to fail with
 *  DATASTORE_ERROR: the date filter named a fixed `$2` placeholder while only one
 *  parameter was bound. The placeholder must be numbered from its bound-parameter
 *  position ($1 without a project, $2 with one) in BOTH the overall roll-up query
 *  and the top-tags query.
 *
 *    (a) { period: 'week' } with no projectId resolves, counts >= 1 session, and
 *        counts at least 1 fewer session than { period: 'all' } with no projectId.
 *    (b) { period: 'week', projectId } counts exactly the recent session and its
 *        top tags hold the recent tag but not the old one.
 *    (c) { period: 'all', projectId } counts both sessions and both tags.
 *
 * DB target: the disposable throwaway DB provisioned + migrated by the CI gate
 * (DATABASE_* env point at it).
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';

// Restore real crypto so each created session gets a distinct UUID (the global
// vitest.setup.ts mocks randomUUID with a resettable counter).
vi.unmock('crypto');
vi.unmock('node:crypto');

import { randomUUID } from 'node:crypto';
import { db } from '../config/database.js';
import { SessionStatsService } from '../services/session/domain/stats/SessionStatsService.js';

const STAMP = Date.now();
const PROJECT_NAME = `stats-period-P-${STAMP}`;
const RECENT_TAG = `period-recent-${STAMP}`;
const OLD_TAG = `period-old-${STAMP}`;

let projectId: string;

async function insertSession(startedAtSql: string, tag: string): Promise<void> {
  await db.query(
    `INSERT INTO sessions (id, project_id, agent_type, started_at, ended_at, status, tags)
     VALUES ($1, $2, 'claude-code', ${startedAtSql}, NOW(), 'active', $3)`,
    [randomUUID(), projectId, [tag]]
  );
}

beforeAll(async () => {
  projectId = (
    await db.query(
      `INSERT INTO projects (name, description) VALUES ($1, 'stats period test') RETURNING id`,
      [PROJECT_NAME]
    )
  ).rows[0].id;

  await insertSession("NOW() - interval '1 hour'", RECENT_TAG);
  await insertSession("NOW() - interval '20 days'", OLD_TAG);
});

afterAll(async () => {
  try {
    await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
  } catch {
    /* ignore */
  }
  await db.end();
});

describe('getSessionStatsEnhanced period filter', () => {
  test('period=week with NO projectId resolves and excludes older sessions', async () => {
    const week = await SessionStatsService.getSessionStatsEnhanced({ period: 'week' });
    const all = await SessionStatsService.getSessionStatsEnhanced({ period: 'all' });

    expect(week.overall.totalSessions).toBeGreaterThanOrEqual(1);
    expect(week.overall.totalSessions).toBeLessThanOrEqual(all.overall.totalSessions - 1);
  });

  test('period=week with projectId counts only the recent session and its tag', async () => {
    const stats = await SessionStatsService.getSessionStatsEnhanced({ period: 'week', projectId });

    expect(stats.overall.totalSessions).toBe(1);
    expect(stats.topTags).toContain(RECENT_TAG);
    expect(stats.topTags).not.toContain(OLD_TAG);
  });

  test('period=all with projectId counts both sessions and both tags', async () => {
    const stats = await SessionStatsService.getSessionStatsEnhanced({ period: 'all', projectId });

    expect(stats.overall.totalSessions).toBe(2);
    expect(stats.topTags).toContain(RECENT_TAG);
    expect(stats.topTags).toContain(OLD_TAG);
  });
});
