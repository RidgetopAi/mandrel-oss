#!/usr/bin/env node
/**
 * Standalone one-time data repair for an earlier task (needs migration 105's
 * mandrel_handoff_lane function). Moved out of the schema runner: the runner
 * carries schema only. Idempotent — a second run deletes nothing.
 *   npx tsx scripts/repair-handoff-lanes.ts
 */
import type { Pool } from 'pg';
import { db, initializeDatabase } from '../src/config/database.js';
import { repairCrossLaneHandoffSupersession } from '../src/services/handoffLaneRepair.js';

/** Run the repair on `pool` and log the same line the runner used to. Returns rows removed. */
export async function runHandoffLaneRepair(pool: Pool = db): Promise<number> {
  const n = await repairCrossLaneHandoffSupersession(pool);
  if (n > 0) console.log(`🔧 Removed ${n} cross-lane auto handoff-supersession edge(s)`);
  return n;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  initializeDatabase()
    .then(() => runHandoffLaneRepair())
    .then(() => db.end())
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
