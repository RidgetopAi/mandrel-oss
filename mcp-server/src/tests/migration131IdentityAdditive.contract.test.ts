/**
 * Identity, additive. Every claim is made against the DB the repo's migrate
 * script built (baseline plus every later migration), reading the catalog and the rows:
 *
 *   (a) every principals row but the seeded one is kind 'human'; exactly one row is 'service', and
 *       it is the instance principal (username 'instance', role 'service', no credential).
 *   (b) principal_project_state has exactly the documented columns, NOT NULLs, primary key and
 *       cascading foreign keys; principals.owner_principal_id is an FK to principals SET NULL.
 *   Inside a transaction that always rolls back:
 *   (d) a second 'service' row fails with SQLSTATE 23505.
 *   (e) a 'human' row with no credential fails 23514; an 'agent' row with none succeeds.
 *   (f) a principal_project_state row with key_kind 'other' fails 23514.
 *   (g) deleting a project removes its principal_project_state rows.
 *
 * Needs a migrated DB (run the migrate script first). Sets no process.env.
 */
import { describe, test, expect } from 'vitest';
import type { PoolClient } from 'pg';
import { db } from '../config/database.js';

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

const uniq = () => `m131-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

async function insertAdmin(
  c: PoolClient,
  kind: string,
  opts: { password?: string | null } = {},
): Promise<string> {
  const n = uniq();
  const r = await c.query(
    `INSERT INTO principals (username, email, role, kind, password_hash)
     VALUES ($1, $2, 'user', $3, $4) RETURNING id`,
    [n, `${n}@example.invalid`, kind, opts.password ?? null],
  );
  return r.rows[0].id as string;
}

describe('identity, additive', () => {
  test('(a) every other row is human; exactly one service row: the instance principal', async () => {
    const kinds = await db.query(`SELECT kind, count(*)::int AS n FROM principals GROUP BY kind`);
    const byKind = Object.fromEntries(kinds.rows.map((r) => [r.kind, r.n]));
    expect(Object.keys(byKind).filter((k) => k !== 'human' && k !== 'service')).toEqual([]);
    expect(byKind.service).toBe(1);
    const svc = await db.query(`SELECT username, role, password_hash, auth_user_id FROM principals WHERE kind = 'service'`);
    expect(svc.rows).toEqual([{ username: 'instance', role: 'service', password_hash: null, auth_user_id: null }]);
  });

  test('(b) principal_project_state shape and the owner_principal_id foreign key', async () => {
    const cols = await db.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'principal_project_state' ORDER BY column_name`,
    );
    expect(cols.rows).toEqual([
      { column_name: 'key_kind', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'principal_id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'project_id', data_type: 'uuid', is_nullable: 'NO' },
      { column_name: 'scope_key', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    ]);
    const pk = await db.query(
      `SELECT array_agg(a.attname::text ORDER BY k.ord) AS cols
         FROM pg_constraint con
         CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
        WHERE con.conrelid = 'public.principal_project_state'::regclass AND con.contype = 'p'`,
    );
    expect(pk.rows[0].cols).toEqual(['principal_id', 'scope_key']);

    const fks = await db.query(
      `SELECT a.attname AS col, con.confrelid::regclass::text AS parent, con.confdeltype AS del
         FROM pg_constraint con
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f' AND con.conrelid = 'public.principal_project_state'::regclass
        ORDER BY a.attname`,
    );
    expect(fks.rows).toEqual([
      { col: 'principal_id', parent: 'principals', del: 'c' },
      { col: 'project_id', parent: 'projects', del: 'c' },
    ]);

    const owner = await db.query(
      `SELECT con.confrelid::regclass::text AS parent, con.confdeltype AS del
         FROM pg_constraint con
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f' AND con.conrelid = 'public.principals'::regclass AND a.attname = 'owner_principal_id'`,
    );
    expect(owner.rows).toEqual([{ parent: 'principals', del: 'n' }]);
  });

  test('(d) a second service row fails with SQLSTATE 23505', async () => {
    await checked(async (c) => {
      await expect(insertAdmin(c, 'service')).rejects.toMatchObject({ code: '23505' });
    });
  });

  test('(e) a human with no credential fails 23514; an agent with none succeeds', async () => {
    await checked(async (c) => {
      await expect(insertAdmin(c, 'human')).rejects.toMatchObject({ code: '23514' });
    });
    await checked(async (c) => {
      const id = await insertAdmin(c, 'agent');
      const r = await c.query(`SELECT kind, password_hash, auth_user_id FROM principals WHERE id = $1`, [id]);
      expect(r.rows).toEqual([{ kind: 'agent', password_hash: null, auth_user_id: null }]);
    });
  });

  test("(f) principal_project_state key_kind 'other' fails with SQLSTATE 23514", async () => {
    await checked(async (c) => {
      const principal = await insertAdmin(c, 'human', { password: 'x' });
      const p = await c.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [uniq()]);
      await expect(
        c.query(
          `INSERT INTO principal_project_state (principal_id, scope_key, project_id, key_kind) VALUES ($1, 'h', $2, 'other')`,
          [principal, p.rows[0].id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  test('(g) deleting a project removes its principal_project_state rows', async () => {
    await checked(async (c) => {
      const principal = await insertAdmin(c, 'human', { password: 'x' });
      const p = await c.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [uniq()]);
      const projectId = p.rows[0].id as string;
      for (const kind of ['declared', 'transport', 'handle']) {
        await c.query(
          `INSERT INTO principal_project_state (principal_id, scope_key, project_id, key_kind) VALUES ($1, $2, $3, $4)`,
          [principal, `h-${kind}`, projectId, kind],
        );
      }
      const count = async () =>
        (await c.query(`SELECT count(*)::int AS n FROM principal_project_state WHERE project_id = $1`, [projectId]))
          .rows[0].n;
      expect(await count()).toBe(3);
      await c.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
      expect(await count()).toBe(0);
    });
  });
});
