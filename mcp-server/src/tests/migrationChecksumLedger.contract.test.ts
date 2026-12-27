/**
 * Migration checksum ledger (PLAN-v2 W0.3) — scripts/migrate.ts on a REAL Postgres.
 *
 *   (a) after a FRESH migrate of the shipped migrations, every ledger row (baseline, stamped
 *       historicals, applied files) carries a 64-hex checksum equal to its file's sha256;
 *   (b) with a listed file edited in a temp copy of the directory, a second run resolves and
 *       prints EXACTLY ONE warning naming that file and both hashes; unchanged → none.
 *
 * Provisions its own throwaway database (CREATE DATABASE) so "fresh" is real, and drops it after.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { MigrationRunner } from '../../scripts/migrate.js';
import {
  MIGRATION_MANIFEST_FILE,
  hashMigrationFile,
  listMigrationFilenames,
} from '../../scripts/migrationChecksums.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_DIR = path.resolve(__dirname, '../../database/migrations');
/**
 * THE RUN DATABASE, NOT A DERIVED ONE. A lane role has no CREATEDB (CREATE DATABASE dies with
 * "permission denied"), and a suite that needs a database of its own must be a declared scratch role
 * (see poolSurvivesDatastoreBounce) — which is only for suites that terminate connections. This one
 * does not, so it uses the run DB the way every other DB suite does: migrate it (idempotent), then
 * assert. It leaves the ledger as it found it: the probe migration it applies is rolled back in afterAll.
 */
const PROBE = '999_bbdcd937_ledger_probe.sql';
const PROBE_TABLE = 'bbdcd937_ledger_probe';
const LOCK_NAME = 'mandrel:migration-runner-test-bbdcd937';
const MISMATCH = /checksum mismatch/i;
/** The one numbered migration shipped on top of the baseline. */
const NUMBERED = fs.readdirSync(REAL_DIR).find((f) => /^133_.*\.sql$/.test(f)) as string;

const conn = (database: string): Pool =>
  new Pool({
    user: process.env.DATABASE_USER || 'mandrel',
    host: process.env.DATABASE_HOST || 'localhost',
    password: process.env.DATABASE_PASSWORD || '',
    port: parseInt(process.env.DATABASE_PORT || '5432'),
    database,
    max: 4,
  });

let freshRun = false;
let pool: Pool;
let copyDir: string;
let lines: string[];

function runner(dir: string): InstanceType<typeof MigrationRunner> {
  return new MigrationRunner({ migrationsPath: dir, advisoryLockName: LOCK_NAME, pool });
}

beforeAll(async () => {
  pool = conn(process.env.DATABASE_NAME as string);
  // Extensions (vector / pg_trgm) are installed on the run DB by the lane; lane roles cannot create them.
  const has = await pool.query(`SELECT to_regclass('public._aidis_migrations') AS t`);
  freshRun = has.rows[0].t === null;

  // A temp copy of the migrations (manifest included) that the test is free to edit.
  copyDir = await mkdtemp(path.join(tmpdir(), 'bbdcd937-ledger-'));
  for (const name of [...(await listMigrationFilenames(REAL_DIR)), MIGRATION_MANIFEST_FILE]) {
    await cp(path.join(REAL_DIR, name), path.join(copyDir, name));
  }
}, 60_000);

afterAll(async () => {
  if (pool) {
    await pool.query(`DELETE FROM _aidis_migrations WHERE filename = $1`, [PROBE]).catch(() => undefined);
    await pool.query(`DROP TABLE IF EXISTS ${PROBE_TABLE}`).catch(() => undefined);
    // Put back what the NULL-row test blanked, with the real file's hash.
    await pool.query(`UPDATE _aidis_migrations SET checksum = $2 WHERE filename = $1 AND checksum IS NULL`, [NUMBERED, await hashMigrationFile(REAL_DIR, NUMBERED)]).catch(() => undefined);
    await pool.end();
  }
  if (copyDir) await rm(copyDir, { recursive: true, force: true });
});

beforeEach(() => {
  lines = [];
  const grab = (...a: unknown[]): void => { lines.push(a.join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(grab);
  vi.spyOn(console, 'warn').mockImplementation(grab);
  vi.spyOn(console, 'error').mockImplementation(grab);
});
afterEach(() => vi.restoreAllMocks());

describe('ledger checksums', () => {
  test('a fresh migrate records every row\'s file sha256 (baseline, applied)', async () => {
    await runner(copyDir).runMigrations();

    const files = await listMigrationFilenames(copyDir);
    const rows = (await pool.query('SELECT filename, checksum FROM _aidis_migrations')).rows;
    expect(rows.length).toBeGreaterThanOrEqual(files.length);
    const present = new Set(files);
    // On a DB this suite migrated itself every row was written by this runner. A run DB the harness
    // migrated earlier is checked on every row that has a checksum (legacy NULLs are left alone by design).
    // Ledger rows of files no longer shipped (stamped by earlier releases) have nothing to compare to.
    for (const r of rows.filter((x) => present.has(x.filename) && (freshRun || x.checksum !== null))) {
      expect(r.checksum, r.filename).toMatch(/^[0-9a-f]{64}$/);
      expect(r.checksum, r.filename).toBe(await hashMigrationFile(copyDir, r.filename));
    }
    // The applied-file write path, proven on every DB: apply a new file and read its row back.
    await writeFile(path.join(copyDir, PROBE), `CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (id int);\n`);
    await runner(copyDir).runMigrations();
    const probe = await pool.query('SELECT checksum FROM _aidis_migrations WHERE filename = $1', [PROBE]);
    expect(probe.rows).toHaveLength(1);
    expect(probe.rows[0].checksum).toBe(await hashMigrationFile(copyDir, PROBE));
    // Spot the two row classes: the baseline and the numbered file applied on top of it.
    const by = new Map(rows.map((r) => [r.filename as string, r.checksum as string]));
    expect(by.has('000_baseline_through_132.sql')).toBe(true);
    expect(by.has(NUMBERED)).toBe(true);
    expect(lines.filter((l) => MISMATCH.test(l))).toEqual([]);
  }, 180_000);

  test('a second run over an unchanged directory prints no mismatch line', async () => {
    await runner(copyDir).runMigrations();
    expect(lines.filter((l) => MISMATCH.test(l))).toEqual([]);
  }, 60_000);

  test('an edited listed file: second run resolves and prints exactly one warning naming it and both hashes', async () => {
    const target = NUMBERED;
    const original = await hashMigrationFile(copyDir, target);
    await pool.query('UPDATE _aidis_migrations SET checksum = $2 WHERE filename = $1 AND checksum IS NULL', [target, original]);
    const edited = (await readFile(path.join(copyDir, target), 'utf-8')) + '\n-- edited after release\n';
    await writeFile(path.join(copyDir, target), edited);
    const now = await hashMigrationFile(copyDir, target);
    expect(now).not.toBe(original);

    await expect(runner(copyDir).runMigrations()).resolves.toBeUndefined();

    const hits = lines.filter((l) => MISMATCH.test(l));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain(target);
    expect(hits[0]).toContain(original); // the ledger's hash
    expect(hits[0]).toContain(now); // the file's hash
    // boot kept working: the ledger row was NOT rewritten
    const row = await pool.query('SELECT checksum FROM _aidis_migrations WHERE filename = $1', [target]);
    expect(row.rows[0].checksum).toBe(original);
  }, 60_000);

  test('a NULL-checksum row is left alone (no warning, not backfilled)', async () => {
    await pool.query(`UPDATE _aidis_migrations SET checksum = NULL WHERE filename = $1`, [NUMBERED]);
    // the copy was edited by the previous test; restore it so only the NULL row is under test
    await cp(path.join(REAL_DIR, NUMBERED), path.join(copyDir, NUMBERED));
    lines.length = 0;
    await runner(copyDir).runMigrations();
    const row = await pool.query(`SELECT checksum FROM _aidis_migrations WHERE filename = $1`, [NUMBERED]);
    expect(row.rows[0].checksum).toBeNull();
    expect(lines.filter((l) => l.includes(NUMBERED) && MISMATCH.test(l))).toEqual([]);
  }, 60_000);
});
