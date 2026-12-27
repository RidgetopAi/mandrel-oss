/**
 * Migration 137 drops actor_project_defaults, guarded by principal_project_state. The migration
 * file's SQL runs inside ONE transaction that is always rolled back, against the run database,
 * after a table shaped like actor_project_defaults is recreated (the migrated head has none).
 *   (a) a non-composite row with no matching 'handle' row: the migration raises; table and row remain;
 *   (b) the same row WITH its handle row, plus a composite row ('a/b'): the migration succeeds, the
 *       table is gone, the handle row is unchanged. (b) is what the boot copy produced on each
 *       instance: every non-composite row copied as a handle row, composites skipped;
 *   (c) an empty table: the migration succeeds.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';

const SCRATCH = requireScratchDb('M137');
const MIGRATION = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../../database/migrations/137_drop_actor_project_defaults.sql'),
  'utf8'
);
const ACTOR = 'm137-handle';
const COMPOSITE = 'a/b';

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

async function recreateTable(c: PoolClient): Promise<void> {
  await c.query(`CREATE TABLE public.actor_project_defaults (actor text PRIMARY KEY, project_id uuid NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
}

const tableExists = async (c: PoolClient) =>
  (await c.query(`SELECT to_regclass('public.actor_project_defaults') IS NOT NULL AS present`)).rows[0].present as boolean;
/** One project, the instance principal, and (optionally) the copied handle row for ACTOR. */
async function seed(c: PoolClient, withHandleRow: boolean): Promise<{ projectId: string; principalId: string }> {
  const projectId = (await c.query(`INSERT INTO projects (name) VALUES ('m137-probe') RETURNING id`)).rows[0].id as string;
  const principalId = (await c.query(`SELECT id FROM principals ORDER BY created_at LIMIT 1`)).rows[0].id as string;
  await c.query(`INSERT INTO actor_project_defaults (actor, project_id) VALUES ($1, $2)`, [ACTOR, projectId]);
  if (withHandleRow) {
    await c.query(
      `INSERT INTO principal_project_state (principal_id, scope_key, key_kind, project_id) VALUES ($1, $2, 'handle', $3)`,
      [principalId, ACTOR, projectId]
    );
  }
  return { projectId, principalId };
}

describe('migration 137 drops actor_project_defaults behind a principal_project_state guard', () => {
  it('at head the table does not exist', async () => {
    const r = await pool.query(`SELECT to_regclass('public.actor_project_defaults') AS t`);
    expect(r.rows[0].t).toBeNull();
  });

  it('(a) a non-composite row with no handle row: the migration raises; table and row remain', () =>
    inRolledBackTxn(async (c) => {
      await recreateTable(c);
      await seed(c, false);
      await c.query('SAVEPOINT m');
      await expect(c.query(MIGRATION)).rejects.toThrow(/actor_project_defaults not dropped: 1 non-composite row/);
      await c.query('ROLLBACK TO SAVEPOINT m');
      expect(await tableExists(c)).toBe(true);
      expect((await c.query(`SELECT actor FROM actor_project_defaults`)).rows).toEqual([{ actor: ACTOR }]);
    }));

  it('(b) the handle row present plus a composite row: the migration succeeds, the table is gone, the handle row is unchanged', () =>
    inRolledBackTxn(async (c) => {
      await recreateTable(c);
      const { projectId, principalId } = await seed(c, true);
      await c.query(`INSERT INTO actor_project_defaults (actor, project_id) VALUES ($1, $2)`, [COMPOSITE, projectId]);
      const before = (await c.query(`SELECT * FROM principal_project_state WHERE scope_key = $1`, [ACTOR])).rows;
      expect(before).toHaveLength(1);
      await c.query(MIGRATION);
      expect(await tableExists(c)).toBe(false);
      const after = (await c.query(`SELECT * FROM principal_project_state WHERE scope_key = $1`, [ACTOR])).rows;
      expect(after).toEqual(before);
      expect(after[0]).toMatchObject({ principal_id: principalId, key_kind: 'handle', project_id: projectId });
    }));

  it('(c) an empty table: the migration succeeds', () =>
    inRolledBackTxn(async (c) => {
      await recreateTable(c);
      await c.query(MIGRATION);
      expect(await tableExists(c)).toBe(false);
    }));
});
