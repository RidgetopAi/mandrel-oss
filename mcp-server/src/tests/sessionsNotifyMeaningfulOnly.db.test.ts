/**
 * Migration 123 — sessions NOTIFY only on MEANINGFUL changes (PLAN-v2 W1.3b,
 * an earlier decision option B). DB-backed, against the disposable ci_* DB migrated to head.
 *
 * A dedicated client LISTENs on `aidis_changes` and a scripted sequence runs against one session row:
 *   1 INSERT, 10 bookkeeping UPDATEs (last_activity_at / last_heartbeat_at / counters / updated_at /
 *   metadata), 1 status change, 1 end, 1 DELETE.
 * Expected: EXACTLY insert, status-change(update), end(update), delete — and none for the 10 bookkeeping
 * updates. A sentinel NOTIFY on the same channel marks "everything before me has been delivered".
 *
 * The meaningful set is READ from the single named place (public.sessions_notify_meaningful_columns());
 * a drift guard forces every sessions column to be classified as meaningful or bookkeeping here, so a
 * new column cannot silently join (or miss) the NOTIFY stream.
 *
 * Mutation critic: replace trg_sessions_notify with the pre-123 every-update trigger
 * (notify_aidis_change) -> the bookkeeping-count assertion goes RED (14+ notifications, not 4).
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { db } from '../config/database.js';
import { requireScratchDb } from './helpers/scratchTestDb.js';

const SCRATCH = requireScratchDb('NOTIFY');
const CHANNEL = 'aidis_changes';

/** Columns that are bookkeeping by decision (anything not meaningful). Drift-guarded below. */
const BOOKKEEPING_COLUMNS = [
  'id', 'started_at', 'context_summary', 'tokens_used', 'metadata', 'updated_at', 'active_branch',
  'working_commit_sha', 'commits_contributed', 'pattern_preferences', 'insights_generated',
  'last_pattern_analysis', 'last_activity_at', 'display_id', 'input_tokens', 'output_tokens',
  'total_tokens', 'tasks_created', 'tasks_updated', 'tasks_completed', 'contexts_created',
  'lines_added', 'lines_deleted', 'lines_net', 'productivity_score', 'files_modified_count',
  'activity_count', 'token_id', 'ip_address', 'user_agent', 'decisions_created', 'connection_id',
  'created_via_connection', 'creation_reason', 'last_heartbeat_at', 'last_explicit_heartbeat_at',
  'expect_next_within_sec',
];

const FLUSH_TIMEOUT_MS = 4000;

type Evt = { entity: string; action: string; id: string; projectId: string | null; at: string };

let listener: pg.Client;
let received: Array<Evt & { sentinel?: string }> = [];
let meaningful: string[] = [];

async function flush(): Promise<void> {
  const tag = `sentinel-${Math.random().toString(36).slice(2)}`;
  await db.query(`SELECT pg_notify($1, $2)`, [CHANNEL, JSON.stringify({ sentinel: tag })]);
  const deadline = Date.now() + FLUSH_TIMEOUT_MS;
  while (!received.some((e) => e.sentinel === tag)) {
    if (Date.now() > deadline) throw new Error('sentinel NOTIFY never arrived');
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeAll(async () => {
  listener = new pg.Client({
    host: SCRATCH.host, port: Number(SCRATCH.port), database: SCRATCH.name,
    user: SCRATCH.user, password: SCRATCH.password,
  });
  await listener.connect();
  listener.on('notification', (m) => {
    try { received.push(JSON.parse(m.payload ?? '{}')); } catch { /* ignore non-JSON */ }
  });
  await listener.query(`LISTEN ${CHANNEL}`);
  meaningful = (await db.query(`SELECT unnest(public.sessions_notify_meaningful_columns()) AS c`)).rows.map((r) => r.c);
});
afterAll(async () => {
  await listener?.end();
});

describe('sessions NOTIFY meaningful-column set', () => {
  test('the named set is non-empty, real columns, and every sessions column is classified exactly once', async () => {
    const cols = (await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='sessions'`,
    )).rows.map((r) => r.column_name as string);
    expect(meaningful.length).toBeGreaterThan(0);
    for (const c of meaningful) expect(cols).toContain(c);
    expect(meaningful.filter((c) => BOOKKEEPING_COLUMNS.includes(c))).toEqual([]); // no overlap
    const unclassified = cols.filter((c) => !meaningful.includes(c) && !BOOKKEEPING_COLUMNS.includes(c));
    expect(unclassified, 'new sessions column: classify it as meaningful (migration) or bookkeeping (this test)').toEqual([]);
  });
});

describe('sessions NOTIFY scripted sequence', () => {
  test('1 insert, 10 bookkeeping updates, 1 status change, 1 end, 1 delete -> exactly insert/status/end/delete', async () => {
    received = [];
    const id = (await db.query(
      `INSERT INTO sessions (agent_type, title, status) VALUES ('notify-test', 'notify seq', 'active') RETURNING id`,
    )).rows[0].id as string;

    const bookkeeping = [
      `last_activity_at = now()`,
      `last_heartbeat_at = now()`,
      `last_explicit_heartbeat_at = now()`,
      `expect_next_within_sec = 120`,
      `contexts_created = contexts_created + 1`,
      `tasks_created = tasks_created + 1`,
      `total_tokens = total_tokens + 500, input_tokens = input_tokens + 300, output_tokens = output_tokens + 200`,
      `activity_count = COALESCE(activity_count,0) + 1`,
      `metadata = '{"k":"v"}'::jsonb`,
      `updated_at = now()`,
    ];
    expect(bookkeeping).toHaveLength(10);
    for (const set of bookkeeping) await db.query(`UPDATE sessions SET ${set} WHERE id = $1`, [id]);

    await db.query(`UPDATE sessions SET status = 'inactive' WHERE id = $1`, [id]);
    await db.query(`UPDATE sessions SET ended_at = now() WHERE id = $1`, [id]);
    await db.query(`DELETE FROM sessions WHERE id = $1`, [id]);
    await flush();

    const mine = received.filter((e) => e.id === id).map((e) => `${e.entity}:${e.action}`);
    expect(mine).toEqual(['sessions:insert', 'sessions:update', 'sessions:update', 'sessions:delete']);
    // and the stream carried nothing else about sessions in the window
    expect(received.filter((e) => e.entity === 'sessions' && e.id !== id)).toEqual([]);
  });

  test('every meaningful column change notifies; an identical-value write does not', async () => {
    const id = (await db.query(
      `INSERT INTO sessions (agent_type, title, status) VALUES ('notify-test', 'notify cols', 'active') RETURNING id`,
    )).rows[0].id as string;
    try {
      received = [];
      await db.query(`UPDATE sessions SET title = title WHERE id = $1`, [id]);          // no change
      await db.query(`UPDATE sessions SET status = status WHERE id = $1`, [id]);        // no change
      await flush();
      expect(received.filter((e) => e.id === id && e.action === 'update')).toHaveLength(0);

      const changes: Array<[string, string]> = [
        ['title', `title = 'renamed'`],
        ['description', `description = 'd'`],
        ['session_goal', `session_goal = 'g'`],
        ['agent_display_name', `agent_display_name = 'Agent X'`],
        ['ai_model', `ai_model = 'm'`],
        ['tags', `tags = ARRAY['a']`],
        ['actor', `actor = 'coordinator'`],
        ['actor_declared', `actor_declared = 'Coordinator'`],
        ['agent_type', `agent_type = 'other-agent'`],
      ];
      for (const [col, set] of changes) {
        expect(meaningful, `${col} must be in the named set`).toContain(col);
        received = [];
        await db.query(`UPDATE sessions SET ${set} WHERE id = $1`, [id]);
        await flush();
        expect(received.filter((e) => e.id === id && e.action === 'update'), `${col} change must notify`).toHaveLength(1);
      }
    } finally {
      await db.query(`DELETE FROM sessions WHERE id = $1`, [id]);
    }
  });

  test('payload shape is the notify_aidis_change contract (entity/action/id/projectId/at)', async () => {
    received = [];
    const id = (await db.query(`INSERT INTO sessions (agent_type, title) VALUES ('notify-test','payload') RETURNING id`)).rows[0].id as string;
    await db.query(`DELETE FROM sessions WHERE id = $1`, [id]);
    await flush();
    const ins = received.find((e) => e.id === id && e.action === 'insert');
    expect(ins).toMatchObject({ entity: 'sessions', action: 'insert', id, projectId: null });
    expect(ins?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});
