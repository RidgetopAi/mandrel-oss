/**
 * Migration runner hardening — scripts/migrate.ts.
 *
 * Four claims, each proved against a REAL Postgres through the real MigrationRunner with a
 * throwaway fixture directory of migration files (never the shipped migrations):
 *
 *   (1) a Postgres advisory lock serialises concurrent runs for the whole run;
 *   (2) files numbered > 120 apply in ONE transaction with their ledger row (<= 120 unchanged);
 *   (3) a non-fresh DB whose highest applied number is below BASELINE_THROUGH is refused;
 *   (4) a failing migration prints the REAL SQLSTATE + message, not the redacted DATASTORE ref.
 *
 * Needs the lane's migrated scratch DB (DATABASE_NAME etc.), like every DB-backed test here.
 * Every fixture file/table carries the an earlier change marker and is removed in afterEach.
 */

import { describe, test, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../config/database.js';
import { MigrationRunner } from '../../scripts/migrate.js';

const MARK = 'd7b08f82';
const LOCK_NAME = `mandrel:migration-runner-test-${MARK}`;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

let dir: string;
let logs: string[];
let errors: string[];

async function fixture(filename: string, sql: string): Promise<void> {
  await writeFile(path.join(dir, filename), sql, 'utf8');
}

function runner(extra: { baselineThrough?: number } = {}): InstanceType<typeof MigrationRunner> {
  return new MigrationRunner({ migrationsPath: dir, advisoryLockName: LOCK_NAME, ...extra });
}

async function tableExists(name: string): Promise<boolean> {
  const r = await db.query('SELECT to_regclass($1) IS NOT NULL AS e', [`public.${name}`]);
  return r.rows[0].e === true;
}

async function ledgerCount(like: string): Promise<number> {
  const r = await db.query('SELECT COUNT(*)::int AS n FROM _aidis_migrations WHERE filename LIKE $1', [like]);
  return r.rows[0].n;
}

async function highestApplied(): Promise<number> {
  const r = await db.query('SELECT MAX(migration_number)::bigint AS m FROM _aidis_migrations');
  return Number(r.rows[0].m);
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), `migrate-${MARK}-`));
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
  await db.query('DELETE FROM _aidis_migrations WHERE filename LIKE $1', [`%${MARK}%`]);
  const t = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE $1`, [`%${MARK}%`]);
  for (const row of t.rows) await db.query(`DROP TABLE IF EXISTS public."${row.tablename}" CASCADE`);
});

afterAll(async () => {
  await db.end();
});

describe('(1) advisory lock serialises concurrent runs', () => {
  test('second run waits for the first; the file is applied exactly once', async () => {
    const table = `lock_probe_${MARK}`;
    // No IF NOT EXISTS on purpose: a double apply is a hard error, not a silent no-op.
    await fixture(`9101_${MARK}_lock_probe.sql`, `CREATE TABLE ${table} (id int); SELECT pg_sleep(1.5);`);

    const lockPredicate = `locktype = 'advisory'
      AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('${LOCK_NAME}', 0)`;
    const poll = async (granted: boolean): Promise<void> => {
      const deadline = Date.now() + 8000;
      for (;;) {
        const r = await db.query(`SELECT 1 FROM pg_locks WHERE ${lockPredicate} AND granted = $1`, [granted]);
        if (r.rowCount) return;
        if (Date.now() > deadline) throw new Error(`advisory lock never observed granted=${granted}`);
        await new Promise((res) => setTimeout(res, 25));
      }
    };

    const a = runner().runMigrations();
    await poll(true); // A holds the lock
    const b = runner().runMigrations();
    await poll(false); // B is queued behind it — the serialisation, observed directly

    await Promise.all([a, b]); // neither may fail (no "relation already exists")
    expect(await ledgerCount(`9101_${MARK}%`)).toBe(1);
    expect(await tableExists(table)).toBe(true);
    const applied = logs.filter((l) => l.includes(`Applied migration: 9101_${MARK}`));
    expect(applied).toHaveLength(1);
    // And the lock is released at the end: nobody holds it any more.
    const left = await db.query(`SELECT 1 FROM pg_locks WHERE ${lockPredicate}`);
    expect(left.rowCount).toBe(0);
  });
});

describe('(2) files above 120 apply atomically with their ledger row', () => {
  test('a file that fails partway leaves neither its schema change nor its ledger row', async () => {
    const table = `atomic_partial_${MARK}`;
    await fixture(`9102_${MARK}_partial.sql`, `CREATE TABLE ${table} (id int); SELECT 1/0;`);
    await expect(runner().runMigrations()).rejects.toBeDefined();
    expect(await tableExists(table)).toBe(false);
    expect(await ledgerCount(`9102_${MARK}%`)).toBe(0);
  });

  test('a failure at COMMIT (after the ledger row is written) rolls the ledger row back too', async () => {
    const parent = `atomic_dfr_parent_${MARK}`;
    const child = `atomic_dfr_child_${MARK}`;
    // The deferred FK is violated, so the statements all succeed and the ledger INSERT runs
    // BEFORE the failure, which only fires at COMMIT. A ledger row written on any other
    // connection (e.g. the pool) would survive; one on the migration's transaction cannot.
    await fixture(
      `9105_${MARK}_deferred_commit_failure.sql`,
      `CREATE TABLE ${parent} (id int PRIMARY KEY);
       CREATE TABLE ${child} (pid int REFERENCES ${parent}(id) DEFERRABLE INITIALLY DEFERRED);
       INSERT INTO ${child} VALUES (1);`
    );
    await expect(runner().runMigrations()).rejects.toBeDefined();
    expect(await tableExists(parent)).toBe(false);
    expect(await tableExists(child)).toBe(false);
    expect(await ledgerCount(`9105_${MARK}%`)).toBe(0);
  });

  test('the ledger row failing rolls the schema change back too', async () => {
    const table = `atomic_ledger_${MARK}`;
    // The SQL succeeds; the ledger INSERT fails (migration_number is an INTEGER and this
    // filename's number overflows it). The change must not survive without its row.
    const filename = `99999999999_${MARK}_ledger_overflow.sql`;
    await fixture(filename, `CREATE TABLE ${table} (id int);`);
    await expect(runner().runMigrations()).rejects.toBeDefined();
    expect(await tableExists(table)).toBe(false);
    expect(await ledgerCount(`%${MARK}_ledger_overflow%`)).toBe(0);
  });

  test('a healthy file above 120 is applied and recorded', async () => {
    const table = `atomic_ok_${MARK}`;
    await fixture(`9103_${MARK}_ok.sql`, `CREATE TABLE ${table} (id int);`);
    await runner().runMigrations();
    expect(await tableExists(table)).toBe(true);
    expect(await ledgerCount(`9103_${MARK}%`)).toBe(1);
  });

  test('a file above 120 may not manage its own transaction', async () => {
    const table = `atomic_own_txn_${MARK}`;
    await fixture(`9104_${MARK}_own_txn.sql`, `BEGIN;\nCREATE TABLE ${table} (id int);\nCOMMIT;`);
    await expect(runner().runMigrations()).rejects.toThrow(/must not contain BEGIN\/COMMIT/);
    expect(await tableExists(table)).toBe(false);
  });

  test('a function body ending in END; is not mistaken for transaction control', async () => {
    const fn = `atomic_fn_${MARK}`;
    await fixture(`9105_${MARK}_fn.sql`,
      `CREATE FUNCTION ${fn}() RETURNS int LANGUAGE plpgsql AS $$\nBEGIN\n  RETURN 1;\nEND;\n$$;`);
    await runner().runMigrations();
    expect(await ledgerCount(`9105_${MARK}%`)).toBe(1);
    await db.query(`DROP FUNCTION IF EXISTS public.${fn}()`);
  });

  test('files numbered 120 or below run exactly as before (own BEGIN/COMMIT, CONCURRENTLY)', async () => {
    const t1 = `legacy_txn_${MARK}`;
    const t2 = `legacy_conc_${MARK}`;
    await fixture(`101_${MARK}_own_txn.sql`, `BEGIN;\nCREATE TABLE ${t1} (id int);\nCOMMIT;`);
    await fixture(`102_${MARK}_concurrently.sql`,
      `CREATE TABLE ${t2} (id int);\n`); // a CONCURRENTLY file is its own statement below
    await fixture(`103_${MARK}_concurrently_idx.sql`, `CREATE INDEX CONCURRENTLY idx_${t2} ON ${t2} (id);`);
    await runner().runMigrations(); // would raise "cannot run inside a transaction block" if wrapped
    expect(await tableExists(t1)).toBe(true);
    expect(await tableExists(t2)).toBe(true);
    expect(await ledgerCount(`%${MARK}%`)).toBe(3);
  });
});

describe('(3) a DB below BASELINE_THROUGH is refused', () => {
  test('injected baseline above the DB\'s highest applied number is refused, naming both', async () => {
    const highest = await highestApplied();
    const injected = highest + 1000;
    await fixture(`9105_${MARK}_never.sql`, `CREATE TABLE never_${MARK} (id int);`);

    await expect(runner({ baselineThrough: injected }).runMigrations()).rejects.toThrow(
      new RegExp(`BASELINE_THROUGH[\\s\\S]*${injected}|${String(highest).padStart(3, '0')}[\\s\\S]*BASELINE_THROUGH`),
    );
    const printed = errors.join('\n');
    expect(printed).toContain('BASELINE_THROUGH');
    expect(printed).toContain(String(highest).padStart(3, '0'));
    expect(await tableExists(`never_${MARK}`)).toBe(false); // nothing ran
  });

  test('the refusal runs BEFORE the self-heal: a refused database is not stamped', async () => {
    // The shape the self-heal matches (core tables present, no ledger row for the baseline
    // file) on a database below the cutoff. Run in the other order, the self-heal would stamp
    // every file numbered <= the cutoff unrun and the refusal would then see the cutoff itself.
    const BASELINE = '000_baseline_through_132.sql';
    const highest = await highestApplied();
    const injected = highest + 1000;
    await fixture(BASELINE, 'SELECT 1;');
    await fixture(`500_${MARK}_never_stamped.sql`, 'SELECT 1;');
    const saved = (await db.query('SELECT filename, migration_number, checksum FROM _aidis_migrations WHERE filename = $1', [BASELINE])).rows;
    await db.query('DELETE FROM _aidis_migrations WHERE filename = $1', [BASELINE]);
    try {
      const before = (await db.query('SELECT COUNT(*)::int AS n FROM _aidis_migrations')).rows[0].n;
      await expect(runner({ baselineThrough: injected }).runMigrations()).rejects.toThrow(/Refusing to migrate.*BASELINE_THROUGH/s);
      expect((await db.query('SELECT COUNT(*)::int AS n FROM _aidis_migrations')).rows[0].n).toBe(before);
      expect(await ledgerCount(`500_${MARK}%`)).toBe(0);
      expect(await ledgerCount(BASELINE)).toBe(0);
    } finally {
      for (const r of saved) {
        await db.query('INSERT INTO _aidis_migrations (filename, migration_number, checksum) VALUES ($1, $2, $3) ON CONFLICT (filename) DO NOTHING', [r.filename, r.migration_number, r.checksum]);
      }
    }
  });

  test('a database at head is unaffected', async () => {
    await expect(runner().runMigrations()).resolves.toBeUndefined();
    expect(errors.join('\n')).not.toContain('Refusing');
  });

  test('hole-filling an unapplied file above the baseline (the 115a case) still applies', async () => {
    const table = `hole_${MARK}`;
    // Number 110 is below BASELINE_THROUGH, but the pending loop never filters by number: a file
    // whose filename is not in the ledger still applies — exactly the 115a shape.
    await fixture(`110_${MARK}_hole.sql`, `CREATE TABLE ${table} (id int);`);
    await runner().runMigrations();
    expect(await tableExists(table)).toBe(true);
    expect(await ledgerCount(`110_${MARK}%`)).toBe(1);
  });

  test('the literal BASELINE_THROUGH line the schema preflight parses is unchanged', () => {
    const src = readFileSync(path.resolve(__dirname, '../../scripts/migrate.ts'), 'utf8');
    expect(src.split('\n')).toContain('const BASELINE_THROUGH = 132; // highest migration number folded into the baseline');
    expect(src).toMatch(/^const BASELINE_THROUGH = 132;/m);
  });
});

describe('(4) a failing migration prints the real Postgres error', () => {
  test.each([
    ['above 120', `9106_${MARK}_boom.sql`],
    ['120 or below', `104_${MARK}_boom.sql`],
  ])('%s: the printed output carries the SQLSTATE and message', async (_label, filename) => {
    await fixture(filename, 'SELECT 1/0;');
    await expect(runner().runMigrations()).rejects.toBeDefined();
    const printed = errors.join('\n');
    expect(printed).toContain('22012'); // division_by_zero
    expect(printed).toContain('division by zero');
    expect(printed).toContain(filename);
    // The runner's OWN lines (not the pool's server-side log line) carry the real error.
    const own = errors.filter((l) => l.startsWith('❌') || l.startsWith('   ')).join('\n');
    expect(own).toContain('[22012] division by zero');
    expect(own).not.toMatch(/DATASTORE_ERROR|ref:/);
  });
});
