/**
 * REPROJECT SATELLITE COVERAGE — the guard that stops config/reprojectConfig.ts rotting.
 *
 * THE CLASS: a move has to update the DENORMALIZED `project_id` copies that travel with a
 * record, and which tables those are is DECLARED (no catalog fact can tell us — the columns
 * involved are polymorphic and carry no foreign key). A hand-written allow-list of "the
 * tables we move" is the shape that silently under-covers after the next migration: the
 * migration author has no reason to visit a TypeScript file, and the resulting half-move is
 * invisible — no error, no missing row, just a record that has gone blind on a
 * project-scoped read.
 *
 * SO THE DECLARATION IS NOT AN ALLOW-LIST. It is a CLASSIFICATION OF THE WHOLE POPULATION,
 * and this test reads that population off the LIVE CATALOG and REDs on anything unclassified
 * (in either direction). A new project-scoped table cannot land without someone answering
 * "does this follow a record, and why not?" — the failure mode is a red test at the moment
 * the migration merges, not a corrupted move six weeks later.
 *
 * DENY BY DEFAULT: unclassified is a FINDING, never a pass.
 */

import { describe, test, expect, afterAll } from 'vitest';
import { db } from '../config/database.js';
import {
  REPROJECT_SATELLITES,
  SATELLITE_BY_TABLE,
  RECORD_TABLE,
  REPROJECT_RECORD_TYPES,
  followersFor,
  followersThatAreAppendOnly,
} from '../config/reprojectConfig.js';

/** Every BASE TABLE in this database that carries a `project_id` column. */
async function liveProjectScopedTables(): Promise<string[]> {
  const r = await db.query(`
    SELECT t.table_name AS name
      FROM information_schema.tables t
     WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
       AND EXISTS (SELECT 1 FROM information_schema.columns c
                    WHERE c.table_schema = 'public' AND c.table_name = t.table_name
                      AND c.column_name = 'project_id')
     ORDER BY 1`);
  return r.rows.map((row: any) => row.name);
}

/**
 * Every table in the live catalog whose rows cannot be UPDATEd: a row-level BEFORE/INSTEAD OF
 * UPDATE trigger whose function raises and never returns NEW (unconditional refusal), or a
 * DO INSTEAD rule on UPDATE with no action. Read from pg_trigger / pg_rewrite, not remembered.
 */
async function liveUpdateRefusingTables(): Promise<string[]> {
  const t = await db.query(`
    SELECT DISTINCT c.relname AS name
      FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      JOIN pg_proc p ON p.oid = tg.tgfoid
     WHERE NOT tg.tgisinternal
       AND (tg.tgtype & 1) = 1        -- FOR EACH ROW
       AND (tg.tgtype & 16) = 16      -- UPDATE
       AND (tg.tgtype & 2) = 2        -- BEFORE
       AND p.prosrc ~* 'raise\\s+exception'
       AND p.prosrc !~* 'return\\s+new'`);
  const r = await db.query(`
    SELECT DISTINCT c.relname AS name
      FROM pg_rewrite rw
      JOIN pg_class c ON c.oid = rw.ev_class
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
     WHERE rw.ev_type = '2' AND rw.is_instead AND rw.rulename <> '_RETURN'
       AND pg_get_ruledef(rw.oid) ~* 'DO INSTEAD\\s+NOTHING'`);
  return [...t.rows, ...r.rows].map((x: any) => x.name);
}

describe('reproject satellite registry covers the live schema', () => {
  afterAll(async () => {
    await db.end();
  });

  test('G1: EVERY base table carrying project_id is classified (deny by default)', async () => {
    const live = await liveProjectScopedTables();
    expect(live.length, 'sanity: the catalog query found project-scoped tables at all')
      .toBeGreaterThan(10);

    const unclassified = live.filter((t) => !SATELLITE_BY_TABLE.has(t));
    expect(
      unclassified,
      'these tables carry project_id and NOBODY has said whether a record move must ' +
        'update them. Classify each in config/reprojectConfig.ts — "follows" with the ' +
        'columns that tie a row to one record, or "unrelated"/"caller-slot"/"endpoints" ' +
        'with the reason. An unclassified table is a silent half-move.',
    ).toEqual([]);
  });

  test('G2: the registry names no table that does not exist (no dead entries)', async () => {
    const live = new Set(await liveProjectScopedTables());
    const phantom = REPROJECT_SATELLITES.map((s) => s.table).filter((t) => !live.has(t));
    expect(
      phantom,
      'the registry classifies tables that are not in the schema (or no longer carry ' +
        'project_id) — a dead entry reads as coverage it does not provide',
    ).toEqual([]);
  });

  test('G3: every column the registry matches on EXISTS on its table', async () => {
    // The follower loop interpolates these column names into SQL. They come only from this
    // frozen registry (never from caller input), but a typo would make an UPDATE throw at
    // move time rather than at merge time.
    const problems: string[] = [];
    for (const entry of REPROJECT_SATELLITES) {
      if (!entry.match) continue;
      const r = await db.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema='public' AND table_name=$1 AND column_name = ANY($2)`,
        [entry.table, [...entry.match.columns]],
      );
      const found = new Set(r.rows.map((x: any) => x.column_name));
      for (const c of entry.match.columns) {
        if (!found.has(c)) problems.push(`${entry.table}.${c}`);
      }
    }
    expect(problems, 'registry columns that do not exist on their table').toEqual([]);
  });

  test('G4: every non-record class carries its co-located reason', () => {
    const missing = REPROJECT_SATELLITES.filter(
      (s) => s.kind !== 'record' && s.kind !== 'follows' && !s.reason,
    ).map((s) => s.table);
    expect(
      missing,
      'a table that does NOT follow a record must say why, next to the decision — a bare ' +
        'exclusion is indistinguishable from an oversight',
    ).toEqual([]);
  });

  test('G5: every "follows" entry declares how its rows tie to a record', () => {
    const missing = REPROJECT_SATELLITES.filter((s) => s.kind === 'follows' && !s.match).map(
      (s) => s.table,
    );
    expect(missing, 'a follower with no match clause cannot be moved').toEqual([]);
  });

  test('G6: the three record tables are classified as records, and every record type has one', () => {
    for (const type of REPROJECT_RECORD_TYPES) {
      const table = RECORD_TABLE[type];
      expect(SATELLITE_BY_TABLE.get(table)?.kind, `${table} must be the 'record' class`).toBe(
        'record',
      );
      // A record table is never also a follower of itself.
      expect(followersFor(type).map((f) => f.table)).not.toContain(table);
    }
  });

  test('G7: no UPDATE-refusing (append-only) table is classified "follows"', async () => {
    const refusing = await liveUpdateRefusingTables();
    expect(refusing, 'sanity: the catalog probe finds task_claim_events (migration 067)')
      .toContain('task_claim_events');
    const bad = followersThatAreAppendOnly(REPROJECT_SATELLITES, refusing);
    expect(
      bad,
      'these tables are classified "follows" (restamped with an UPDATE on every move) but the ' +
        'database REFUSES updates to them, so any move of a record with rows here aborts with ' +
        'DATASTORE_ERROR. Classify them "append-only" and read them by record id.',
    ).toEqual([]);
  });

  test('G8: every project-scoped append-only table is classified "append-only" or "unrelated"', async () => {
    const live = new Set(await liveProjectScopedTables());
    const refusing = (await liveUpdateRefusingTables()).filter((t) => live.has(t));
    const wrong = refusing.filter((t) => {
      const k = SATELLITE_BY_TABLE.get(t)?.kind;
      return k !== 'append-only' && k !== 'unrelated' && k !== 'endpoints' && k !== 'caller-slot';
    });
    expect(wrong, 'append-only tables must be explicitly classified, never record/follows').toEqual([]);
  });

  test('G9: the guard itself catches a fixture append-only table listed as "follows"', () => {
    const fixture = [
      { table: 'fixture_audit_log', kind: 'follows' as const, match: { columns: ['task_id'], types: ['task' as const] } },
      { table: 'fixture_plain', kind: 'follows' as const, match: { columns: ['task_id'], types: ['task' as const] } },
    ];
    expect(followersThatAreAppendOnly(fixture, ['fixture_audit_log'])).toEqual(['fixture_audit_log']);
    expect(followersThatAreAppendOnly(fixture, [])).toEqual([]);
  });
});
