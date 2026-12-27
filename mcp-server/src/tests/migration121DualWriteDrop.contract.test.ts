/**
 * Migration 121 — DUAL-WRITE MACHINERY DROP contract test.
 *
 * The P2.3 dual-write layer was never cut over. 121 drops its 5 row triggers, every function,
 * the config/stats/routing tables and the shadow tables; migrate.ts no longer seeds
 * dual_write_config. Claims, all made against the database the repo's migrate script built:
 *
 *   (a) CATALOG: no trigger whose function is a dual-write function, no pg_proc named
 *       like '%dual_write%' (or '%shadow%'/'%cutover%'), and none of the dropped relations/types.
 *   (b) FRESH-DB WRITES: an INSERT into projects, sessions, contexts, tasks and analytics_events
 *       each succeeds on a DB with NO dual_write_config row (the seed is gone). With the trigger
 *       still present and no seed, the first write 500s — so this fails if 121 is missing.
 *
 * ISOLATION: (b) runs inside one transaction that always ROLLBACKs.
 */

import { describe, test, expect, afterAll } from 'vitest';
import { db } from '../config/database.js';

const DROPPED_RELATIONS = [
  'dual_write_config', 'dual_write_stats', 'traffic_routing_config',
  'contexts_shadow', 'sessions_shadow', 'projects_shadow', 'analytics_events_shadow',
  'agent_tasks_shadow', 'cutover_performance_metrics',
];

describe('migration 121 drops the dual-write machinery', () => {
  afterAll(async () => {
    await db.end();
  });

  test('(a) no dual-write trigger, function, table or type remains', async () => {
    const trig = await db.query(
      `SELECT tgrelid::regclass::text AS tbl, tgname FROM pg_trigger t
         JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE NOT t.tgisinternal AND (p.proname ILIKE '%dual_write%' OR p.proname ILIKE '%shadow%')`);
    expect(trig.rows).toEqual([]);

    const procs = await db.query(
      `SELECT proname FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace
          AND (proname ILIKE '%dual_write%' OR proname ILIKE '%shadow%' OR proname ILIKE '%cutover%')`);
    expect(procs.rows).toEqual([]);

    const rels = await db.query(
      `SELECT relname FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1::text[])`, [DROPPED_RELATIONS]);
    expect(rels.rows).toEqual([]);

    const types = await db.query(
      `SELECT typname FROM pg_type
        WHERE typnamespace = 'public'::regnamespace AND typname IN ('shadow_sync_status','cutover_stage')`);
    expect(types.rows).toEqual([]);
  });

  test('(b) a fresh DB accepts a write to each formerly-triggered table', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const p = await client.query(`INSERT INTO projects (name) VALUES ('m121-probe') RETURNING id`);
      const pid = p.rows[0].id;
      const ins: Array<[string, unknown[]]> = [
        [`INSERT INTO sessions (project_id, agent_type) VALUES ($1, 'claude-code')`, [pid]],
        [`INSERT INTO contexts (project_id, context_type, content) VALUES ($1, 'note', 'm121 probe')`, [pid]],
        [`INSERT INTO tasks (project_id, title) VALUES ($1, 'm121 probe')`, [pid]],
        [`INSERT INTO analytics_events (actor, event_type) VALUES ('system', 'm121-probe')`, []],
      ];
      for (const [sql, params] of ins) {
        const r = await client.query(sql, params);
        expect(r.rowCount).toBe(1);
      }

    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
