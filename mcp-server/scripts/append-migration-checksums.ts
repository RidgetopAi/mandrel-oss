#!/usr/bin/env node
/**
 * Append a CHECKSUMS.txt line for every migration file not yet listed.
 * Never rewrites an existing line. Run it in the same change that adds a migration:
 *   npx tsx scripts/append-migration-checksums.ts [migrations-dir]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendMissingChecksums, MIGRATION_MANIFEST_FILE } from './migrationChecksums.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function main(dir: string = path.join(__dirname, '..', 'database', 'migrations')): Promise<string[]> {
  const added = await appendMissingChecksums(dir);
  if (added.length === 0) console.log(`${MIGRATION_MANIFEST_FILE}: every migration file is already listed.`);
  else for (const f of added) console.log(`${MIGRATION_MANIFEST_FILE}: appended ${f}`);
  return added;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv[2]).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
