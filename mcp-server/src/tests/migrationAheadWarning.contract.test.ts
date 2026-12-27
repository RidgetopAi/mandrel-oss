/**
 * Migration runner "database is ahead of this image" warning — scripts/migrate.ts.
 *
 * When the ledger's highest migration_number exceeds the highest-numbered file the image
 * ships (an older image started against a newer database — a rollback), the runner logs
 * exactly ONE line containing `ahead of this image` naming both numbers, then carries on:
 * it never throws and never touches the ledger.
 *
 *   (a) ledger above every file the runner sees → one ahead line, both numbers, resolves,
 *       ledger row count unchanged;
 *   (b) ledger at the image's highest file → no ahead line;
 *   (c) a pending file still applies as before, with no ahead line;
 *   (d) the below-BASELINE refusal still throws as before.
 *
 * Real Postgres through the real MigrationRunner against a throwaway fixture directory.
 * Needs the lane's migrated scratch DB (DATABASE_NAME etc.). Every fixture row/table carries
 * the MARK and is removed in afterEach. This file writes no environment variables.
 */

import { describe, test, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { db } from '../config/database.js';
import { MigrationRunner } from '../../scripts/migrate.js';

const MARK = 'a4e1c9d2';
const LOCK_NAME = `mandrel:migration-runner-test-${MARK}`;
const AHEAD_PHRASE = 'ahead of this image';

// Numbers far above any real migration, so the fixture "image" and the fixture ledger rows
// are the highest things in the database for the duration of a test.
const SHIPPED_HIGH = 9201;
const LEDGER_AHEAD = 9299;

let dir: string;
let output: string[];

async function fixture(filename: string, sql: string): Promise<void> {
  await writeFile(path.join(dir, filename), sql, 'utf8');
}

async function ledgerRow(filename: string, num: number): Promise<void> {
  await db.query(
    'INSERT INTO _aidis_migrations (filename, migration_number) VALUES ($1, $2)',
    [filename, num],
  );
}

async function ledgerTotal(): Promise<number> {
  const r = await db.query('SELECT COUNT(*)::int AS n FROM _aidis_migrations');
  return r.rows[0].n;
}

function runner(extra: { baselineThrough?: number } = {}): InstanceType<typeof MigrationRunner> {
  return new MigrationRunner({ migrationsPath: dir, advisoryLockName: LOCK_NAME, ...extra });
}

function aheadLines(): string[] {
  return output.filter(l => l.includes(AHEAD_PHRASE));
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), `migrate-${MARK}-`));
  output = [];
  for (const m of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, m).mockImplementation((...a) => { output.push(a.join(' ')); });
  }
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

describe('database ahead of this image', () => {
  test('(a) ledger above every shipped file: one ahead line naming both numbers, resolves, ledger unchanged', async () => {
    await fixture(`${SHIPPED_HIGH}_${MARK}_shipped.sql`, `SELECT 1;`);
    await ledgerRow(`${SHIPPED_HIGH}_${MARK}_shipped.sql`, SHIPPED_HIGH);
    await ledgerRow(`${LEDGER_AHEAD}_${MARK}_newer_than_image.sql`, LEDGER_AHEAD);
    const before = await ledgerTotal();

    await expect(runner().runMigrations()).resolves.toBeUndefined();

    const lines = aheadLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(String(LEDGER_AHEAD));
    expect(lines[0]).toContain(String(SHIPPED_HIGH));
    expect(await ledgerTotal()).toBe(before);
  });

  test('(b) ledger at the image\'s highest file: no ahead line', async () => {
    await fixture(`${SHIPPED_HIGH}_${MARK}_shipped.sql`, `SELECT 1;`);
    await ledgerRow(`${SHIPPED_HIGH}_${MARK}_shipped.sql`, SHIPPED_HIGH);

    await expect(runner().runMigrations()).resolves.toBeUndefined();

    expect(aheadLines()).toHaveLength(0);
  });

  test('(c) a pending file still applies, with no ahead line', async () => {
    const table = `pending_${MARK}`;
    await ledgerRow(`${SHIPPED_HIGH - 1}_${MARK}_prior.sql`, SHIPPED_HIGH - 1);
    await fixture(`${SHIPPED_HIGH}_${MARK}_pending.sql`, `CREATE TABLE ${table} (id int);`);

    await runner().runMigrations();

    const t = await db.query('SELECT to_regclass($1) IS NOT NULL AS e', [`public.${table}`]);
    expect(t.rows[0].e).toBe(true);
    const row = await db.query('SELECT 1 FROM _aidis_migrations WHERE filename = $1', [`${SHIPPED_HIGH}_${MARK}_pending.sql`]);
    expect(row.rowCount).toBe(1);
    expect(aheadLines()).toHaveLength(0);
  });

  test('(d) the below-BASELINE refusal still throws as before', async () => {
    const r = await db.query('SELECT MAX(migration_number)::bigint AS m FROM _aidis_migrations');
    const highest = Number(r.rows[0].m);
    const injected = highest + 1000;
    await fixture(`${SHIPPED_HIGH}_${MARK}_never.sql`, `SELECT 1;`);

    await expect(runner({ baselineThrough: injected }).runMigrations()).rejects.toThrow(/Refusing to migrate.*BASELINE_THROUGH/s);
    expect(aheadLines()).toHaveLength(0);
  });
});
