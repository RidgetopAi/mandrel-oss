/**
 * Migration 139 drops sessions.user_id, guarded by a refusal while any row carries one. The migration
 * file's SQL runs inside ONE transaction that is always rolled back, against the run database, after the
 * pre-migration state is re-created on the migrated head: the nullable uuid column, its FK to principals
 * ON DELETE SET NULL, the partial index idx_sessions_user_id, and sessions_notify_meaningful_columns()
 * listing 'user_id' last.
 *   (a) one sessions row with user_id set: the migration raises naming the count; the column exists and
 *       the row still carries its user_id;
 *   (b) every user_id null: the migration succeeds; column, FK and index are gone; the function returns the
 *       same names in the same order minus 'user_id', each a sessions column;
 *   (c) the migration applied a second time on the dropped schema succeeds.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';

const SCRATCH = requireScratchDb('M139');
const MIGRATION = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../../database/migrations/139_drop_session_owner_column.sql'),
  'utf8'
);
const FK_NAME = 'sessions_user_id_fkey';
const INDEX_NAME = 'idx_sessions_user_id';
const FUNCTION_SQL = 'public.sessions_notify_meaningful_columns()';

/** The meaningful set as it stood before 139 minus 'user_id' — pinned here so a reordered migration cannot hide behind a DB migrated from it. */
const EXPECTED_ORDER = [
  'status', 'ended_at', 'title', 'agent_display_name', 'description', 'session_goal',
  'tags', 'ai_model', 'project_id', 'agent_type', 'actor', 'actor_declared',
];

let pool: Pool;

beforeAll(() => {
  pool = new Pool({ host: SCRATCH.host, port: Number(SCRATCH.port), database: SCRATCH.name, user: SCRATCH.user, password: SCRATCH.password });
});

afterAll(async () => {
  await pool?.end();
});

async function inRolledBackTxn(fn: (c: PoolClient) => Promise<void>): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

const meaningful = async (c: PoolClient) =>
  (await c.query(`SELECT unnest(${FUNCTION_SQL}) AS name`)).rows.map((r) => r.name as string);
const hasColumn = async (c: PoolClient) =>
  (await c.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='sessions' AND column_name='user_id'`)).rowCount === 1;
const hasFk = async (c: PoolClient) =>
  (await c.query(`SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = 'public.sessions'::regclass`, [FK_NAME])).rowCount === 1;
const hasIndex = async (c: PoolClient) =>
  (await c.query(`SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname = $1`, [INDEX_NAME])).rowCount === 1;
const sessionColumns = async (c: PoolClient) =>
  (await c.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='sessions'`)).rows.map((r) => r.column_name as string);

/** The pre-migration state, re-created on the migrated head. Returns the meaningful set before 139. */
async function recreatePreState(c: PoolClient): Promise<string[]> {
  const head = EXPECTED_ORDER;
  await c.query(`ALTER TABLE public.sessions ADD COLUMN user_id uuid`);
  await c.query(`ALTER TABLE public.sessions ADD CONSTRAINT ${FK_NAME} FOREIGN KEY (user_id) REFERENCES public.principals(id) ON DELETE SET NULL`);
  await c.query(`CREATE INDEX ${INDEX_NAME} ON public.sessions USING btree (user_id) WHERE (user_id IS NOT NULL)`);
  const names = [...head, 'user_id'];
  await c.query(
    `CREATE OR REPLACE FUNCTION ${FUNCTION_SQL} RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT ARRAY[${names
      .map((n) => `'${n}'`)
      .join(',')}]::text[] $f$`
  );
  return head;
}

async function insertSession(c: PoolClient, userId: string | null): Promise<string> {
  return (await c.query(`INSERT INTO public.sessions (agent_type, user_id) VALUES ('m139-probe', $1) RETURNING id`, [userId])).rows[0].id as string;
}
const principal = async (c: PoolClient) => (await c.query(`SELECT id FROM principals ORDER BY created_at LIMIT 1`)).rows[0].id as string;

describe('migration 139 drops sessions.user_id behind a no-row-carries-it guard', () => {
  it('at head the column, FK and index do not exist and the meaningful set names only sessions columns', () =>
    inRolledBackTxn(async (c) => {
      expect(await hasColumn(c)).toBe(false);
      expect(await hasFk(c)).toBe(false);
      expect(await hasIndex(c)).toBe(false);
      expect(await meaningful(c)).toEqual(EXPECTED_ORDER);
      const cols = await sessionColumns(c);
      for (const n of await meaningful(c)) expect(cols).toContain(n);
    }));

  it('(a) one row with user_id set: the migration raises naming the count; the column and the row remain', () =>
    inRolledBackTxn(async (c) => {
      await recreatePreState(c);
      const uid = await principal(c);
      const sid = await insertSession(c, uid);
      await insertSession(c, null);
      await c.query('SAVEPOINT m');
      await expect(c.query(MIGRATION)).rejects.toThrow(/sessions\.user_id not dropped: 1 sessions row\(s\) still carry a user_id/);
      await c.query('ROLLBACK TO SAVEPOINT m');
      expect(await hasColumn(c)).toBe(true);
      expect(await hasFk(c)).toBe(true);
      expect(await hasIndex(c)).toBe(true);
      expect((await meaningful(c)).at(-1)).toBe('user_id');
      expect((await c.query(`SELECT user_id FROM sessions WHERE id = $1`, [sid])).rows).toEqual([{ user_id: uid }]);
    }));

  it('(b) every user_id null: the migration succeeds; column, FK, index gone; set unchanged minus user_id, in order', () =>
    inRolledBackTxn(async (c) => {
      await recreatePreState(c);
      await insertSession(c, null);
      expect((await c.query(`SELECT count(*)::int AS n FROM sessions`)).rows[0].n).toBeGreaterThanOrEqual(1);
      const before = await meaningful(c);
      expect(before.at(-1)).toBe('user_id');
      await c.query(MIGRATION);
      expect(await hasColumn(c)).toBe(false);
      expect(await hasFk(c)).toBe(false);
      expect(await hasIndex(c)).toBe(false);
      const after = await meaningful(c);
      expect(after).toEqual(before.filter((n) => n !== 'user_id'));
      expect(after).toEqual(EXPECTED_ORDER);
      const cols = await sessionColumns(c);
      for (const n of after) expect(cols).toContain(n);
    }));

  it('(c) applied a second time on the dropped schema: succeeds', () =>
    inRolledBackTxn(async (c) => {
      await recreatePreState(c);
      await c.query(MIGRATION);
      await c.query(MIGRATION);
      expect(await hasColumn(c)).toBe(false);
    }));
});
