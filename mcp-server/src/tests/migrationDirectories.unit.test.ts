/**
 * MIGRATION DIRECTORIES — one live directory, nothing the runner never reads.
 *
 * The runner (scripts/migrate.ts) applies only the top-level *.sql files of
 * database/migrations. Anything else kept there (down-migration files, notes) is never run,
 * and any other directory named `migrations` is SQL nothing reads. Policy is roll-forward.
 *
 * DB-free: filesystem walk only.
 */
import { describe, test, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMigrationFilenames, MIGRATION_MANIFEST_FILE } from '../../scripts/migrationChecksums.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const mcpServerRoot = path.resolve(here, '..', '..');
const repoRoot = path.resolve(mcpServerRoot, '..');
const liveDir = path.join(mcpServerRoot, 'database', 'migrations');
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build']);

function findMigrationsDirs(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === 'migrations') found.push(full);
    findMigrationsDirs(full, found);
  }
  return found;
}

const rel = (p: string): string => path.relative(repoRoot, p).split(path.sep).join('/');

describe('migration directories', () => {
  test('every entry of database/migrations is a file the runner lists, or the checksum manifest', async () => {
    const runnerFiles = new Set(await listMigrationFilenames(liveDir));
    const stray = readdirSync(liveDir)
      .filter((name) => !runnerFiles.has(name) && name !== MIGRATION_MANIFEST_FILE)
      .map((name) => `${rel(liveDir)}/${name}`);
    expect(stray, `entries the runner never reads: ${stray.join(', ')}`).toEqual([]);
  });

  test('the only directory named migrations under mcp-server and mandrel-command is database/migrations', () => {
    const found = [
      ...findMigrationsDirs(mcpServerRoot),
      ...findMigrationsDirs(path.join(repoRoot, 'mandrel-command')),
    ].map(rel);
    const extra = found.filter((d) => d !== rel(liveDir));
    expect(extra, `directories named migrations that nothing reads: ${extra.join(', ')}`).toEqual([]);
    expect(found).toEqual([rel(liveDir)]);
  });
});
