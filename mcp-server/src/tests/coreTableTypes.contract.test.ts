/**
 * CORE TABLE TYPES — the migrated-database half (W3.3 codegen).
 *
 * src/infra/db/tables/coreTables.generated.ts is written by scripts/gen-core-table-types.ts from
 * information_schema. The DB-free seal test (coreTableTypes.unit.test.ts) catches a stale or
 * hand-edited file against scripts/schema-reference.sql.txt; THIS test closes the chain on a real
 * database: it regenerates the file in memory from the database it runs against and asserts byte
 * equality with the committed file, so a generator whose output stopped matching the catalog (a
 * changed mapping, a wrong nullability rule) is caught even when the reference text is unchanged.
 *
 * It first asserts the six core tables exist in information_schema.tables, so it can never pass
 * on an empty database. It reads information_schema, so static stage 0c3 runs it whenever a
 * migration changes; the full stage 1 runs it on every full gate.
 *
 * Needs a MIGRATED database (npx tsx scripts/migrate.ts).
 * Run alone:  npx vitest run src/tests/coreTableTypes.contract.test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { db } from '../config/database.js';

const GENERATOR = path.resolve(__dirname, '../../scripts/gen-core-table-types.ts');
const GENERATED = path.resolve(__dirname, '../infra/db/tables/coreTables.generated.ts');

interface Generator {
  CORE_SCHEMA: string;
  CORE_TABLES: ReadonlyArray<{ table: string; iface: string }>;
  generateCoreTables: (reader: { query: (sql: string, v?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<string>;
}

describe('coreTables.generated.ts against a migrated database', () => {
  it('the six core tables exist (this test never passes on an empty database)', async () => {
    const g = (await import(/* @vite-ignore */ GENERATOR)) as Generator;
    const res = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[])`,
      [g.CORE_SCHEMA, g.CORE_TABLES.map((t) => t.table)],
    );
    expect(res.rows.map((r) => r.table_name).sort()).toEqual(g.CORE_TABLES.map((t) => t.table).sort());
  });

  it('a fresh in-memory generation is byte-identical to the committed file', async () => {
    const g = (await import(/* @vite-ignore */ GENERATOR)) as Generator;
    const fresh = await g.generateCoreTables(db);
    const committed = fs.readFileSync(GENERATED, 'utf8');
    expect(
      fresh === committed,
      'coreTables.generated.ts differs from what the generator produces on this migrated database. ' +
        'Run `npm run db:types` in mcp-server/ and commit the result (if the diff is not a column change, the generator or its mapping regressed).',
    ).toBe(true);
  });
});
