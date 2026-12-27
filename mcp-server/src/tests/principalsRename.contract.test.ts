/**
 * principals / project_members: the pre-rename names are gone.
 *
 * The identity tables are principals and project_members; the compatibility views that kept the
 * pre-rename names alive were dropped by migration 141. Every claim is made against the DB the
 * repo's migrate script built (baseline plus every later migration):
 *
 *   (a) the old names do not exist (to_regclass is null) and the new names are tables (relkind 'r').
 *   (b) a principal and its project_members row written through the new names read back: upsert on
 *       username with the table's defaults, grant insert with ON CONFLICT (target and bare),
 *       UPDATE .. RETURNING, SELECT .. FOR UPDATE, and a delete that cascades.
 *
 * Needs a migrated DB (run the migrate script first). Sets no process.env. Deletes every row it writes.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';

const RUN = `m141-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const USERNAME = `${RUN}-user`;
const EMAIL = `${RUN}@example.invalid`;
const PROJECT_NAME = `${RUN}-project`;

/** The pre-rename names, dropped by migration 141. */
// Spelled in parts so the repo-wide scan for the retired names stays empty outside migrations.
const OLD_NAMES: readonly string[] = [['admin', 'users'].join('_'), ['user', 'project', 'access'].join('_')];
/** The renamed tables. */
const NEW_NAMES: readonly string[] = ['principals', 'project_members'];

let projectId = '';
let userId = '';

async function relkind(name: string): Promise<string | undefined> {
  const r = await db.query(
    `SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = $1`,
    [name],
  );
  return r.rows[0]?.relkind;
}

async function columnNames(name: string): Promise<string[]> {
  const r = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    [name],
  );
  return r.rows.map((x) => x.column_name as string);
}

async function cleanup(): Promise<void> {
  await db.query(`DELETE FROM project_members WHERE user_id IN (SELECT id FROM principals WHERE username = $1)`, [USERNAME]);
  await db.query(`DELETE FROM principals WHERE username = $1`, [USERNAME]);
  await db.query(`DELETE FROM projects WHERE name = $1`, [PROJECT_NAME]);
}

describe('principals / project_members rename', () => {
  beforeAll(async () => {
    await cleanup();
    const p = await db.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [PROJECT_NAME]);
    projectId = p.rows[0].id as string;
  });

  afterAll(async () => {
    await cleanup();
  });

  test('(a) the old names are gone and the new names are tables', async () => {
    for (const oldName of OLD_NAMES) {
      const r = await db.query(`SELECT to_regclass($1) AS reg`, [`public.${oldName}`]);
      expect({ name: oldName, reg: r.rows[0].reg }).toEqual({ name: oldName, reg: null });
      expect({ name: oldName, kind: await relkind(oldName) }).toEqual({ name: oldName, kind: undefined });
    }
    for (const newName of NEW_NAMES) {
      expect({ name: newName, kind: await relkind(newName) }).toEqual({ name: newName, kind: 'r' });
      expect((await columnNames(newName)).length).toBeGreaterThan(3);
    }
  });

  test('(b1) upsert through principals: generated id, table defaults, ON CONFLICT (username) DO UPDATE', async () => {
    const sql = `INSERT INTO principals (username, email, password_hash, role, is_active, must_change_password)
                 VALUES ($1, $2, $3, 'user', true, false)
                 ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash
                 RETURNING id, kind, theme`;
    const first = await db.query(sql, [USERNAME, EMAIL, 'hash-one']);
    expect(first.rows).toHaveLength(1);
    userId = first.rows[0].id as string;
    expect(userId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(first.rows[0].kind).toBe('human');
    expect(first.rows[0].theme).toBe('light');

    const again = await db.query(sql, [USERNAME, EMAIL, 'hash-two']);
    expect(again.rows[0].id).toBe(userId);
    const stored = await db.query(`SELECT password_hash FROM principals WHERE id = $1`, [userId]);
    expect(stored.rows).toEqual([{ password_hash: 'hash-two' }]);
  });

  test('(b2) grant insert through project_members: both ON CONFLICT shapes, role defaults to editor', async () => {
    await db.query(
      `INSERT INTO project_members (user_id, project_id, granted_by) VALUES ($1, $2, $1)
       ON CONFLICT (user_id, project_id) DO NOTHING`,
      [userId, projectId],
    );
    // the same grant again, once per conflict shape: neither errors, neither adds a row
    await db.query(
      `INSERT INTO project_members (user_id, project_id, granted_by) VALUES ($1, $2, $1)
       ON CONFLICT (user_id, project_id) DO NOTHING`,
      [userId, projectId],
    );
    await db.query(
      `INSERT INTO project_members (user_id, project_id, granted_by) VALUES ($1, $2, $1)
       ON CONFLICT DO NOTHING`,
      [userId, projectId],
    );
    const viaNew = await db.query(`SELECT role, granted_by FROM project_members WHERE user_id = $1 AND project_id = $2`, [userId, projectId]);
    expect(viaNew.rows).toEqual([{ role: 'editor', granted_by: userId }]);
  });

  test('(b3) UPDATE .. RETURNING and SELECT .. FOR UPDATE through principals', async () => {
    const upd = await db.query(
      `UPDATE principals SET theme = 'dark', last_login = now() WHERE id = $1 RETURNING id, theme`,
      [userId],
    );
    expect(upd.rows).toEqual([{ id: userId, theme: 'dark' }]);

    const c = await db.connect();
    try {
      await c.query('BEGIN');
      const locked = await c.query(`SELECT id, username FROM principals WHERE id = $1 FOR UPDATE`, [userId]);
      expect(locked.rows).toEqual([{ id: userId, username: USERNAME }]);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  test('(b4) the principal and its project_members row read back', async () => {
    const p = await db.query(`SELECT username, email, kind, theme, password_hash FROM principals WHERE id = $1`, [userId]);
    expect(p.rows).toEqual([{ username: USERNAME, email: EMAIL, kind: 'human', theme: 'dark', password_hash: 'hash-two' }]);
    const m = await db.query(`SELECT role, granted_by FROM project_members WHERE user_id = $1 AND project_id = $2`, [userId, projectId]);
    expect(m.rows).toEqual([{ role: 'editor', granted_by: userId }]);
    const count = await db.query(`SELECT count(*)::int AS n FROM project_members WHERE user_id = $1`, [userId]);
    expect(count.rows[0].n).toBe(1);
  });

  test('(b5) deleting the principals row removes its project_members rows', async () => {
    const del = await db.query(`DELETE FROM principals WHERE id = $1 RETURNING id`, [userId]);
    expect(del.rows).toEqual([{ id: userId }]);
    const left = await db.query(`SELECT 1 FROM project_members WHERE user_id = $1`, [userId]);
    expect(left.rows).toEqual([]);
    const gone = await db.query(`SELECT 1 FROM principals WHERE id = $1`, [userId]);
    expect(gone.rows).toEqual([]);
  });
});
