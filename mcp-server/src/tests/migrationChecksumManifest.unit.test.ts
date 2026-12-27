/**
 * Migration checksum manifest (PLAN-v2 W0.3) — NO database.
 *
 * database/migrations/CHECKSUMS.txt pins the sha256 of every migration file. This is the CI
 * check: GREEN at HEAD; RED naming the file when one byte of a listed migration changes, and
 * RED naming the file when a migration has no manifest line. Adding a migration means appending
 * its line (npx tsx scripts/append-migration-checksums.ts) in the same change.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, cp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIGRATION_MANIFEST_FILE,
  appendMissingChecksums,
  listMigrationFilenames,
  parseManifest,
  sha256Hex,
  verifyManifest,
} from '../../scripts/migrationChecksums.js';
import { main as appendMain } from '../../scripts/append-migration-checksums.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_DIR = path.resolve(__dirname, '../../database/migrations');

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'bbdcd937-manifest-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Copy only the top-level manifest + .sql files (rollback/ is not a migration). */
async function copyMigrations(): Promise<void> {
  for (const name of [...(await listMigrationFilenames(REAL_DIR)), MIGRATION_MANIFEST_FILE]) {
    await cp(path.join(REAL_DIR, name), path.join(tmp, name));
  }
}

describe('committed manifest vs the real migrations directory', () => {
  test('every migration file is listed with its current sha256 (the CI check)', async () => {
    const problems = await verifyManifest(REAL_DIR);
    expect(problems.map((p) => p.message)).toEqual([]);
  });

  test('the manifest lists exactly the *.sql files, one line each', async () => {
    const files = await listMigrationFilenames(REAL_DIR);
    const parsed = parseManifest(await readFile(path.join(REAL_DIR, MIGRATION_MANIFEST_FILE), 'utf-8'));
    expect([...parsed.entries.keys()].sort()).toEqual(files);
    expect(parsed.malformed).toEqual([]);
    expect(parsed.duplicates).toEqual([]);
  });

  test('the manifest is not itself discoverable as a migration', async () => {
    expect(await listMigrationFilenames(REAL_DIR)).not.toContain(MIGRATION_MANIFEST_FILE);
  });
});

describe('the check goes RED, naming the file', () => {
  test('one changed byte in a listed migration', async () => {
    await copyMigrations();
    const target = (await listMigrationFilenames(tmp)).find((f) => f.startsWith('133')) ?? '';
    expect(target).not.toBe('');
    const p = path.join(tmp, target);
    const bytes = await readFile(p);
    bytes[0] = bytes[0] ^ 0x01; // flip one bit of one byte
    await writeFile(p, bytes);

    const problems = await verifyManifest(tmp);
    expect(problems).toHaveLength(1);
    expect(problems[0].kind).toBe('hash-mismatch');
    expect(problems[0].file).toBe(target);
    expect(problems[0].message).toContain(target);
  });

  test('a migration file with no manifest line', async () => {
    await copyMigrations();
    await writeFile(path.join(tmp, '9999_new_unlisted.sql'), 'SELECT 1;\n');
    const problems = await verifyManifest(tmp);
    expect(problems).toHaveLength(1);
    expect(problems[0].kind).toBe('missing-from-manifest');
    expect(problems[0].file).toBe('9999_new_unlisted.sql');
    expect(problems[0].message).toContain('9999_new_unlisted.sql');
  });

  test('a listed file that is gone is reported by name too', async () => {
    await copyMigrations();
    const [first] = await listMigrationFilenames(tmp);
    await rm(path.join(tmp, first));
    const problems = await verifyManifest(tmp);
    expect(problems.map((p) => [p.kind, p.file])).toEqual([['listed-file-absent', first]]);
  });
});

describe('the append script', () => {
  test('adds a line for a new file and leaves every existing line byte-identical', async () => {
    await copyMigrations();
    const before = await readFile(path.join(tmp, MIGRATION_MANIFEST_FILE));
    const sql = 'CREATE TABLE bbdcd937_probe (id int);\n';
    await writeFile(path.join(tmp, '9998_probe.sql'), sql);

    expect(await appendMissingChecksums(tmp)).toEqual(['9998_probe.sql']);

    const after = await readFile(path.join(tmp, MIGRATION_MANIFEST_FILE));
    expect(after.subarray(0, before.length).equals(before)).toBe(true); // existing bytes untouched
    expect(after.subarray(before.length).toString('utf-8')).toBe(`${sha256Hex(sql)}  9998_probe.sql\n`);
    expect(await verifyManifest(tmp)).toEqual([]);

    // A second run is a no-op.
    expect(await appendMissingChecksums(tmp)).toEqual([]);
    expect((await readFile(path.join(tmp, MIGRATION_MANIFEST_FILE))).equals(after)).toBe(true);
  });

  test('never rewrites the line of an EDITED file (that is the CI check\'s job)', async () => {
    await copyMigrations();
    const [first] = await listMigrationFilenames(tmp);
    await writeFile(path.join(tmp, first), '-- tampered\n');
    const before = await readFile(path.join(tmp, MIGRATION_MANIFEST_FILE));
    expect(await appendMissingChecksums(tmp)).toEqual([]);
    expect((await readFile(path.join(tmp, MIGRATION_MANIFEST_FILE))).equals(before)).toBe(true);
    expect((await verifyManifest(tmp)).map((p) => p.file)).toEqual([first]);
  });

  test('the CLI entry appends to a directory it is given', async () => {
    await copyMigrations();
    await writeFile(path.join(tmp, '9997_cli.sql'), 'SELECT 2;\n');
    expect(await appendMain(tmp)).toEqual(['9997_cli.sql']);
    expect(await readdir(tmp)).toContain(MIGRATION_MANIFEST_FILE);
    expect(await verifyManifest(tmp)).toEqual([]);
  });
});
