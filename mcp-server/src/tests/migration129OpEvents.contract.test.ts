/**
 * Migration 129 — op_events: the append-only event table, derived from @mandrel/contracts.
 * Every claim is made against the DB the repo's migrate script built (migrated to head):
 *
 *   (a) COLUMNS == opEventRowSchema keys, and a column is nullable exactly when the schema accepts null.
 *   (b) The quoted literals of the CHECKs on effect / outcome / target_type equal the contract's lists.
 *   (c) NO foreign key on op_events, and none in public references it (rows survive hard deletes).
 *   Inside a transaction that always rolls back:
 *   (d) a minimal insert gets seq / event_id / occurred_at / outcome / data / schema_version from the
 *       defaults, and its `SELECT *` parses with opEventRowSchema.
 *   (e) DELETE of the target record and then its project leaves the event row present and unchanged.
 *   (f) effect 'delete' and outcome 'error' each fail with SQLSTATE 23514.
 *
 * Needs a head-migrated DB (run the migrate script first).
 */
import { describe, test, expect } from 'vitest';
import type { PoolClient } from 'pg';
import {
  opEventRowSchema,
  OP_EVENT_EFFECTS,
  OP_EVENT_OUTCOMES,
  OP_EVENT_TARGET_TYPES,
} from '@mandrel/contracts';
import { db } from '../config/database.js';

const TABLE = 'op_events';

async function checked<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

/** The quoted literals of a CHECK constraint definition, in order of appearance. */
const literals = (def: string): string[] => [...def.matchAll(/'([^']*)'/g)].map((m) => m[1]);

async function checkLiterals(column: string): Promise<string[]> {
  const r = await db.query(
    `SELECT pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
      WHERE con.conrelid = 'public.op_events'::regclass AND con.contype = 'c'
        AND con.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.op_events'::regclass AND attname = $1)]`,
    [column],
  );
  expect(r.rows, `exactly one single-column CHECK on ${column}`).toHaveLength(1);
  return literals(r.rows[0].def);
}

async function seedRecord(c: PoolClient): Promise<{ projectId: string; contextId: string }> {
  const p = await c.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [`op-events-129-${Date.now()}-${Math.random()}`]);
  const projectId = p.rows[0].id as string;
  const x = await c.query(
    `INSERT INTO contexts (project_id, content, context_type) VALUES ($1, 'x', 'note') RETURNING id`,
    [projectId],
  );
  return { projectId, contextId: x.rows[0].id as string };
}

describe('migration 129 — op_events', () => {
  test('(a) column names equal the contract keys; nullability equals the contract', async () => {
    const cols = await db.query(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1`,
      [TABLE],
    );
    const shape = opEventRowSchema.shape as Record<string, { safeParse: (v: unknown) => { success: boolean } }>;
    expect(cols.rows.map((r) => r.column_name).sort()).toEqual(Object.keys(shape).sort());
    for (const r of cols.rows) {
      const acceptsNull = shape[r.column_name].safeParse(null).success;
      expect(r.is_nullable === 'YES', `${r.column_name} nullable`).toBe(acceptsNull);
    }
  });

  test('(b) CHECK literals equal the contract vocabulary', async () => {
    expect(await checkLiterals('effect')).toEqual([...OP_EVENT_EFFECTS]);
    expect(await checkLiterals('outcome')).toEqual([...OP_EVENT_OUTCOMES]);
    expect(await checkLiterals('target_type')).toEqual([...OP_EVENT_TARGET_TYPES]);
  });

  test('(c) no foreign key on op_events and none references it', async () => {
    const r = await db.query(
      `SELECT conname, conrelid::regclass::text AS child, confrelid::regclass::text AS parent
         FROM pg_constraint
        WHERE contype = 'f' AND (conrelid = 'public.op_events'::regclass OR confrelid = 'public.op_events'::regclass)`,
    );
    expect(r.rows).toEqual([]);
  });

  test('(d) defaults fill the minimal insert and SELECT * parses with the contract', async () => {
    await checked(async (c) => {
      const { projectId, contextId } = await seedRecord(c);
      await c.query(
        `INSERT INTO op_events (op_id, effect, project_id, target_type, target_id) VALUES ('test.op', 'write', $1, 'context', $2)`,
        [projectId, contextId],
      );
      const r = await c.query(`SELECT * FROM op_events WHERE project_id = $1`, [projectId]);
      expect(r.rows).toHaveLength(1);
      const row = r.rows[0];
      expect(row.outcome).toBe('ok');
      expect(row.data).toEqual({});
      expect(row.schema_version).toBe(1);
      expect(typeof row.seq).toBe('string');
      expect(row.event_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row.occurred_at).toBeInstanceOf(Date);
      expect(opEventRowSchema.parse(row)).toBeTruthy();
    });
  });

  test('(e) the event row survives deletion of its record and its project', async () => {
    await checked(async (c) => {
      const { projectId, contextId } = await seedRecord(c);
      await c.query(
        `INSERT INTO op_events (op_id, effect, project_id, target_type, target_id) VALUES ('test.op', 'write', $1, 'context', $2)`,
        [projectId, contextId],
      );
      const before = (await c.query(`SELECT * FROM op_events WHERE project_id = $1`, [projectId])).rows;
      await c.query(`DELETE FROM contexts WHERE id = $1`, [contextId]);
      await c.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
      const after = (await c.query(`SELECT * FROM op_events WHERE project_id = $1`, [projectId])).rows;
      expect(before).toHaveLength(1);
      expect(after).toEqual(before);
    });
  });

  test.each([
    ['effect delete', `INSERT INTO op_events (op_id, effect) VALUES ('t', 'delete')`],
    ["outcome error", `INSERT INTO op_events (op_id, effect, outcome) VALUES ('t', 'write', 'error')`],
  ])('(f) %s is refused with SQLSTATE 23514', async (_label, sql) => {
    await checked(async (c) => {
      await expect(c.query(sql)).rejects.toMatchObject({ code: '23514' });
    });
  });
});
