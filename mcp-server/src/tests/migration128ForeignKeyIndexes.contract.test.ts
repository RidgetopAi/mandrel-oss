/**
 * Every foreign key in public is served by an index.
 * Every claim is made against the DB the repo's migrate script built (installed from the baseline plus every later migration):
 *
 *   (a) EVERY FK IS SERVED: for each foreign-key constraint in public, the catalog holds a valid btree
 *       index on the child table whose first k key columns are exactly the FK's k columns (as a set).
 *       A partial index counts only when its predicate is nothing but `<fk column> IS NOT NULL`; an
 *       index that merely contains the column further along, or a partial index with any other
 *       predicate, does not. The answer comes from the catalog, never from the planner's index
 *       choice, so it does not move with the table's row count or statistics: it holds alone, in a
 *       subset of the suite and in the full suite. A populated case and a negative control prove it.
 *   (b) THE 8 FK INDEXES exist on their tables.
 *
 * Needs a migrated DB (run the migrate script first).
 */
import { describe, test, expect } from 'vitest';
import type { PoolClient } from 'pg';
import { db } from '../config/database.js';

/** table -> the index that serves an FK that would otherwise be unindexed. */
const NEW_INDEXES: ReadonlyArray<readonly [string, string]> = [
  ['analysis_session_links', 'idx_analysis_session_links_decision_id'],
  ['analytics_events', 'idx_analytics_events_context_id'],
  ['branch_membership_moves', 'idx_branch_membership_moves_project_id'],
  ['event_log', 'idx_event_log_project_id'],
  ['event_log', 'idx_event_log_session_id'],
  ['task_attachments', 'idx_task_attachments_project_id'],
  ['technical_decisions', 'idx_technical_decisions_superseded_by'],
  ['project_members', 'idx_user_project_access_granted_by'],
];

/** The contract covers every FK in public; a catalog read that finds fewer means the query is broken. */
const MIN_FOREIGN_KEYS = 50;

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

type ForeignKey = { conname: string; table: string; relid: number; attnums: number[]; columns: string[] };

/** Rows a populated table needs before the planner's choice among near-equal indexes can flip. */
const POPULATED_DECISION_ROWS = 40;

/** The table and FK the populated and negative-control cases exercise. */
const DECISIONS_TABLE = 'technical_decisions';
const DECISIONS_FK = 'technical_decisions_project_id_fkey';
const DECISIONS_FK_INDEX = 'idx_technical_decisions_project_type';

/** `<col> IS NOT NULL`, with or without the parentheses and quoting pg_get_expr adds. */
const NOT_NULL_CONJUNCT = /^"?([^"]+)"? IS NOT NULL$/;

/** True when a partial-index predicate is only `IS NOT NULL` tests on FK columns (so it admits every non-null FK value). */
function predicateAdmitsEveryFkValue(predicate: string, columns: string[]): boolean {
  const conjuncts = predicate
    .split(/\s+AND\s+/)
    .map((part) => part.trim().replace(/^\(+/, '').replace(/\)+$/, '').trim());
  return conjuncts.every((part) => {
    const col = NOT_NULL_CONJUNCT.exec(part)?.[1];
    return col !== undefined && columns.includes(col);
  });
}

async function foreignKeys(c: PoolClient): Promise<ForeignKey[]> {
  const r = await c.query(
    `SELECT con.conname, con.conrelid AS relid, t.relname AS tbl, con.conkey::int[] AS attnums,
            ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                   ORDER BY k.ord)::text[] AS columns
       FROM pg_constraint con
       JOIN pg_class t ON t.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'
      ORDER BY t.relname, con.conname`,
  );
  return r.rows.map((x: any) => ({
    conname: x.conname,
    table: x.tbl,
    relid: Number(x.relid),
    attnums: x.attnums,
    columns: x.columns,
  }));
}

/**
 * The FKs no index serves, each as `<constraint> (<table>.<columns>): <why>`.
 * An FK is served when a valid btree index on the child table leads with exactly its columns and is
 * either non-partial or partial on only `<fk column> IS NOT NULL`.
 */
async function unservedForeignKeys(c: PoolClient): Promise<string[]> {
  const fks = await foreignKeys(c);
  expect(fks.length).toBeGreaterThan(MIN_FOREIGN_KEYS);
  const bad: string[] = [];
  for (const fk of fks) {
    const ix = await c.query(
      `SELECT ic.relname AS name, i.indkey::int2[] AS keys, i.indnkeyatts::int AS nkeys,
              pg_get_expr(i.indpred, i.indrelid) AS predicate
         FROM pg_index i
         JOIN pg_class ic ON ic.oid = i.indexrelid
         JOIN pg_am am ON am.oid = ic.relam
        WHERE i.indrelid = $1 AND i.indisvalid AND am.amname = 'btree'`,
      [fk.relid],
    );
    const k = fk.attnums.length;
    const wanted = [...fk.attnums].sort((x, y) => x - y).join();
    const serving = ix.rows.some((row: any) => {
      const lead = (row.keys as number[]).slice(0, k);
      if (row.nkeys < k || [...lead].sort((x, y) => x - y).join() !== wanted) return false;
      return row.predicate === null || predicateAdmitsEveryFkValue(row.predicate, fk.columns);
    });
    if (!serving) {
      bad.push(`${fk.conname} (${fk.table}.${fk.columns.join(',')}): no valid btree index leads with exactly these columns`);
    }
  }
  return bad;
}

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

describe('migration 128 — every foreign key in public is served by an index', () => {
  test('(a) every FK has a valid btree index leading with exactly the FK columns', async () => {
    expect(await checked(unservedForeignKeys)).toEqual([]);
  });

  test('(a) populated: a heavily populated, analyzed table is still served (the answer is the catalog, not the planner)', async () => {
    try {
      const bad = await checked(async (c) => {
        const project = await c.query(`INSERT INTO public.projects (name) VALUES ($1) RETURNING id`, [
          `fk-served-populated-${Date.now()}`,
        ]);
        await c.query(
          `INSERT INTO public.${ident(DECISIONS_TABLE)} (project_id, decision_type, title, description, rationale, status)
           SELECT $1, 'architecture', 'fk served ' || g, 'populated case', 'populated case', 'active'
             FROM generate_series(1, $2) g`,
          [project.rows[0].id, POPULATED_DECISION_ROWS],
        );
        await c.query(`ANALYZE public.${ident(DECISIONS_TABLE)}`);
        return unservedForeignKeys(c);
      });
      expect(bad).toEqual([]);
    } finally {
      // ANALYZE writes pg_class.reltuples/relpages in place, so the rollback does not undo them.
      await db.query(`ANALYZE public.${ident(DECISIONS_TABLE)}`);
    }
  });

  test('(a) negative control: dropping the FK index leaves exactly that FK unserved', async () => {
    const bad = await checked(async (c) => {
      await c.query(`DROP INDEX public.${ident(DECISIONS_FK_INDEX)}`);
      return unservedForeignKeys(c);
    });
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatch(new RegExp(`^${DECISIONS_FK} \\(${DECISIONS_TABLE}\\.project_id\\): `));
  });

  test('(b) the 9 new indexes exist on their tables', async () => {
    const r = await db.query(
      `SELECT t.relname AS tbl, c.relname AS idx
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public'`,
    );
    const have = new Set(r.rows.map((x: any) => `${x.tbl}.${x.idx}`));
    expect(NEW_INDEXES.filter(([t, i]) => !have.has(`${t}.${i}`)).map(([t, i]) => `${t}.${i}`)).toEqual([]);
  });
});
