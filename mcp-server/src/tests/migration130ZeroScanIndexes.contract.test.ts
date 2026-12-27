/**
 * The 15 unused indexes are gone and nothing they were not is.
 * Every claim is made against the DB the repo's migrate script built (installed from the baseline plus every later migration):
 *
 *   (a) NONE OF THE 15 DROPPED INDEXES exists in public.
 *   (b) THE TWO KEPT INDEXES exist: idx_sessions_timeout_check and idx_contexts_search_tsv.
 *   (c) EVERY PK, UNIQUE AND EXCLUDE CONSTRAINT in public still has its backing index.
 *
 * Needs a migrated DB (run the migrate script first). Writes no process.env.
 */
import { describe, test, expect } from 'vitest';
import type { PoolClient } from 'pg';
import { db } from '../config/database.js';

/** table -> index that must not exist. */
const DROPPED_INDEXES: ReadonlyArray<readonly [string, string]> = [
  ['contexts', 'idx_contexts_content_fts'],
  ['contexts', 'idx_contexts_declared_limbs'],
  ['contexts', 'idx_contexts_insights'],
  ['contexts', 'idx_contexts_pattern_relevance'],
  ['session_activities', 'idx_session_activities_data'],
  ['session_files', 'idx_session_files_modified'],
  ['session_files', 'idx_session_files_path'],
  ['sessions', 'idx_sessions_activity_summary'],
  ['sessions', 'idx_sessions_contexts_created'],
  ['sessions', 'idx_sessions_files_modified'],
  ['sessions', 'idx_sessions_last_activity'],
  ['sessions', 'idx_sessions_productivity_score'],
  ['sessions', 'idx_sessions_tasks_created'],
  ['sessions', 'idx_sessions_status'],
  ['tasks', 'idx_tasks_dependencies'],
];

/** table -> index that must survive. */
const KEPT_INDEXES: ReadonlyArray<readonly [string, string]> = [
  ['sessions', 'idx_sessions_timeout_check'],
  ['contexts', 'idx_contexts_search_tsv'],
];

/** The constraint check covers the whole schema; a catalog read that finds fewer means the query is broken. */
const MIN_KEYED_CONSTRAINTS = 50;

type Runner = Pick<PoolClient, 'query'>;

async function publicIndexes(c: Runner): Promise<Set<string>> {
  const r = await c.query(
    `SELECT t.relname AS tbl, ic.relname AS idx
       FROM pg_index i
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'`,
  );
  return new Set(r.rows.map((x: any) => `${x.tbl}.${x.idx}`));
}

const missing = (have: Set<string>, want: ReadonlyArray<readonly [string, string]>) =>
  want.filter(([t, i]) => !have.has(`${t}.${i}`)).map(([t, i]) => `${t}.${i}`);

describe('migration 130 — the 15 zero-scan / redundant indexes are dropped', () => {
  test('(a) none of the 15 dropped index names exists in public', async () => {
    const have = new Set((await publicIndexes(db)).values());
    const names = new Set([...have].map((k) => k.slice(k.indexOf('.') + 1)));
    expect(DROPPED_INDEXES).toHaveLength(15);
    expect(DROPPED_INDEXES.filter(([, i]) => names.has(i)).map(([t, i]) => `${t}.${i}`)).toEqual([]);
  });

  test('(b) idx_sessions_timeout_check and idx_contexts_search_tsv exist', async () => {
    expect(missing(await publicIndexes(db), KEPT_INDEXES)).toEqual([]);
  });

  test('(c) every PK, UNIQUE and EXCLUDE constraint in public still has its backing index', async () => {
    const r = await db.query(
      `SELECT con.conname, t.relname AS tbl, con.contype,
              (SELECT count(*) FROM pg_index i WHERE i.indexrelid = con.conindid AND i.indrelid = con.conrelid) AS backed
         FROM pg_constraint con
         JOIN pg_class t ON t.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = con.connamespace
        WHERE n.nspname = 'public' AND con.contype IN ('p', 'u', 'x')
        ORDER BY t.relname, con.conname`,
    );
    expect(r.rows.length).toBeGreaterThan(MIN_KEYED_CONSTRAINTS);
    const bad = r.rows
      .filter((x: any) => Number(x.backed) === 0)
      .map((x: any) => `${x.tbl}.${x.conname} (${x.contype})`);
    expect(bad).toEqual([]);
  });
});
