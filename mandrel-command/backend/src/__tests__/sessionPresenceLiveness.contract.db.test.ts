/**
 * Contract test: the sessions LIST API reads the liveness the presence/explicit split implies
 *, against the REAL migrated schema.
 *
 * Rows are written with the exact column pairs the mcp-server's SessionRepo.recordHeartbeat
 * produces for each source (explicit: both columns; presence: last_heartbeat_at only), then read
 * back through `SessionAnalyticsService.getSessionsList` — the endpoint behind
 * `GET /api/v2/sessions`. The mcp-server half (REAL /mcp transport) is
 * mcp-server/src/tests/presenceVsExplicitHeartbeat.integration.test.ts.
 *
 *   - presence-only + silent past lostAfter AND liveActivityWithin  -> `dormant`, never `lost`
 *   - explicit heartbeats then silent                                -> `lost`
 *   - explicit stale although presence beats kept arriving           -> `lost`
 *   - the list exposes last_explicit_heartbeat_at for the UI
 */
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { SessionAnalyticsService } from '../services/sessionAnalytics';
import { SESSION_LIVENESS_CONFIG as C } from '../config/sessionLiveness';
import { contractDbConfig, describeContract, assertDbReachable } from './helpers/dbContractGate';
import { projectsScope } from '../services/projectListScope';

describeContract('sessions list: presence beats vs explicit heartbeats (contract)', () => {
  let pool: Pool;
  const projectId = uuidv4();
  const ids = { presenceIdle: uuidv4(), daemon: uuidv4(), mixed: uuidv4(), presenceLive: uuidv4() };
  const silent = Math.max(C.lostAfterSec, C.liveActivityWithinSec) + 120;

  const ins = (id: string, actor: string, hbSec: number | null, explicitSec: number | null, actSec: number) =>
    pool.query(
      `INSERT INTO sessions (id, project_id, agent_type, actor, title, started_at, last_activity_at, last_heartbeat_at, last_explicit_heartbeat_at)
         VALUES ($1, $2, 'claude-code', $3::text, $3::text,
                 NOW() - ($6 || ' seconds')::interval, NOW() - ($6 || ' seconds')::interval,
                 CASE WHEN $4::int IS NULL THEN NULL ELSE NOW() - ($4 || ' seconds')::interval END,
                 CASE WHEN $5::int IS NULL THEN NULL ELSE NOW() - ($5 || ' seconds')::interval END)`,
      [id, projectId, actor, hbSec, explicitSec, String(actSec)]
    );

  beforeAll(async () => {
    pool = new Pool(contractDbConfig);
    await assertDbReachable(pool);
    await pool.query(`INSERT INTO projects (id, name, description, created_at) VALUES ($1, $2, 'presence liveness contract', NOW())`, [
      projectId,
      `preslive-${projectId.slice(0, 8)}`,
    ]);
    await ins(ids.presenceIdle, 'idle-agent', silent, null, silent); // the coordinator idle between asks
    await ins(ids.presenceLive, 'busy-agent', 5, null, 5);
    await ins(ids.daemon, 'daemon', silent, silent, silent); // explicit heartbeats, then stopped
    await ins(ids.mixed, 'mixed', 5, silent, silent); // presence kept beating, explicit timer stalled
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DELETE FROM sessions WHERE project_id = $1`, [projectId]);
      await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    } catch {
      /* best-effort cleanup */
    } finally {
      await pool.end();
    }
  });

  const list = async () => (await SessionAnalyticsService.getSessionsList({ scope: projectsScope([projectId]) })).sessions;

  test('presence-only session silent past lostAfter and liveActivityWithin -> dormant, never lost', async () => {
    const s = (await list()).find((r) => r.id === ids.presenceIdle);
    expect(s.liveness).toBe('dormant');
    expect(s.last_explicit_heartbeat_at).toBeNull();
    expect(s.last_heartbeat_at).not.toBeNull();
  });

  test('presence-only session with a fresh beat is live', async () => {
    expect((await list()).find((r) => r.id === ids.presenceLive).liveness).toBe('live');
  });

  test('explicit heartbeats then silence -> lost (unchanged daemon behaviour)', async () => {
    const s = (await list()).find((r) => r.id === ids.daemon);
    expect(s.liveness).toBe('lost');
    expect(s.last_explicit_heartbeat_at).not.toBeNull();
  });

  test('explicit timer stalled while presence beats keep arriving -> lost (a LOST daemon never hides)', async () => {
    expect((await list()).find((r) => r.id === ids.mixed).liveness).toBe('lost');
  });
});
