#!/usr/bin/env node

/**
 * SUPERSESSION RECONCILE — CLI runner.
 *
 * Thin wrapper around src/services/supersessionReconcile.ts. Reads the three supersession
 * stores (superseded_by pointer, superseded status, supersedes edge), reports every
 * disagreement by class, and with --apply mints only the missing replacement -> replaced
 * edges. Contradicting / edge-only / status-only / cycle / dangling / cross-project rows are
 * listed for a human and never touched.
 *
 * Usage (point DATABASE_* env at the TARGET db):
 *   npx tsx scripts/supersession-reconcile.ts            # dry run (default), writes nothing
 *   npx tsx scripts/supersession-reconcile.ts --apply    # mint the mintable edges
 *   npx tsx scripts/supersession-reconcile.ts --json     # print the report as JSON
 * Exit 0 on success, 1 on failure.
 */

import { db } from '../src/config/database.js';
import { runSupersessionReconcile } from '../src/services/supersessionReconcile.js';
import { formatSupersessionReport } from '../src/services/supersessionClassify.js';

const APPLY = process.argv.includes('--apply');
const JSON_OUT = process.argv.includes('--json');

async function main(): Promise<void> {
  const report = await runSupersessionReconcile({ apply: APPLY, pool: db });
  console.log(JSON_OUT ? JSON.stringify(report, null, 2) : formatSupersessionReport(report));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then(async () => {
      await db.end();
      process.exit(0);
    })
    .catch((error) => {
      console.error('❌ Supersession reconcile failed:', error);
      process.exit(1);
    });
}
