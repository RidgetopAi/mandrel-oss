/**
 * The 9 exact-duplicate indexes are dropped, every constraint-backing index kept.
 * Every claim is made against the DB the repo's migrate script built (installed from the baseline plus every later migration):
 *
 *   (a) NO EXACT DUPLICATES: no two indexes on one public table share key columns, opclasses,
 *       collations, sort options, predicate and expressions.
 *   (b) THE KEPT TWINS exist.
 *   (c) Every PK / UNIQUE / EXCLUDE constraint in public still has its backing index.
 *
 * Needs a migrated DB (run the migrate script first).
 */
import { describe, test, expect } from 'vitest';
import type { PoolClient } from 'pg';
import { db } from '../config/database.js';

/** table -> the twin that must survive the drop of its duplicate. */
const KEPT_TWINS: ReadonlyArray<readonly [string, string]> = [
  ['principals', 'admin_users_email_key'],
  ['principals', 'admin_users_username_key'],
  ['auth_tokens', 'auth_tokens_token_id_key'],
  ['complexity_metrics', 'complexity_metrics_spindle_id_key'],
  ['decision_metrics', 'decision_metrics_spindle_id_key'],
  ['projects', 'projects_name_key'],
  ['session_project_mappings', 'unique_session_mapping'],
  ['sessions', 'sessions_display_id_key'],
  ['tasks', 'idx_tasks_project_id'],
];

type Q = { query: PoolClient['query'] };

async function duplicateGroups(q: Q) {
  const r = await q.query(
    `SELECT i.indrelid::regclass::text AS tbl,
            array_agg(c.relname ORDER BY c.relname) AS idx
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relkind IN ('r', 'p')
      GROUP BY i.indrelid, i.indkey::text, i.indclass::text, i.indcollation::text,
               i.indoption::text, i.indpred IS NOT NULL, pg_get_expr(i.indpred, i.indrelid),
               pg_get_expr(i.indexprs, i.indrelid)
     HAVING count(*) > 1
      ORDER BY 1, 2`,
  );
  return r.rows.map((x: any) => `${x.tbl}: ${x.idx.join(', ')}`);
}

async function missingKeptTwins(q: Q) {
  const r = await q.query(
    `SELECT c.relname, t.relname AS tbl
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public'`,
  );
  const have = new Set(r.rows.map((x: any) => `${x.tbl}.${x.relname}`));
  return KEPT_TWINS.filter(([t, i]) => !have.has(`${t}.${i}`)).map(([t, i]) => `${t}.${i}`);
}

async function constraintsWithoutIndex(q: Q) {
  const r = await q.query(
    `SELECT con.conrelid::regclass::text AS tbl, con.conname
       FROM pg_constraint con
       JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE n.nspname = 'public' AND con.contype IN ('p', 'u', 'x')
        AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid = con.conindid AND i.indrelid = con.conrelid)`,
  );
  return r.rows.map((x: any) => `${x.tbl}.${x.conname}`);
}

describe('migration 127 — exact-duplicate indexes dropped', () => {
  test('(a) no exact-duplicate index groups remain in public', async () => {
    expect(await duplicateGroups(db)).toEqual([]);
  });

  test('(b) the 9 kept twins exist', async () => {
    expect(await missingKeptTwins(db)).toEqual([]);
  });

  test('(c) every PK / UNIQUE / EXCLUDE constraint still has its backing index', async () => {
    expect(await constraintsWithoutIndex(db)).toEqual([]);
  });
});
