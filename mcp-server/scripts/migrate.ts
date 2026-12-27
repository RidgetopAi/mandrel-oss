#!/usr/bin/env node

/**
 * AIDIS Database Migration Runner
 * 
 * This script runs SQL migrations in order to set up and update
 * the AIDIS database schema.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { db, initializeDatabase } from '../src/config/database.js';
import { isDatastoreError } from '../src/utils/datastoreError.js';
import type { Pool, PoolClient } from 'pg';
import { MIGRATION_FILE_SUFFIX, sha256Hex } from './migrationChecksums.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface Migration {
  filename: string;
  content: string;
  number: number;
  /** sha256 (hex) of the file's bytes — what the ledger records in `checksum`. */
  checksum: string;
}

/**
 * Consolidated baseline (squash through migration 132).
 *
 * 000_baseline_through_132.sql is a cleaned schema-only dump of a database migrated
 * through 132 (plus the one seeded principal row) and is the single source of truth
 * for a FRESH database's schema. On a fresh DB the runner executes it and stamps its
 * ledger row; on an EXISTING DB at BASELINE_THROUGH or above only the baseline's own
 * ledger row is added if missing (its SQL never runs). The numbered files 001..132 are
 * no longer in the tree: a ledger that still lists them simply has rows with no file.
 *
 * Migrations numbered ABOVE BASELINE_THROUGH are NOT folded into the baseline and
 * continue to run normally on top of it — both on fresh builds and on existing
 * instances. A DB below BASELINE_THROUGH is refused (see assertNotBelowBaseline).
 */
const BASELINE_FILE = '000_baseline_through_132.sql';
const BASELINE_THROUGH = 132; // highest migration number folded into the baseline

/**
 * Migrations numbered ABOVE this run inside ONE transaction together with their
 * _aidis_migrations ledger row, so a failure leaves neither the schema change nor
 * the row. Files numbered at or below it keep their historical execution exactly
 * (21 of them carry their own BEGIN/COMMIT and 4 use CREATE INDEX CONCURRENTLY,
 * neither of which can be wrapped in an outer transaction).
 */
const TRANSACTIONAL_LEDGER_ABOVE = 120;

/**
 * Session-level Postgres advisory lock key serialising migration runs. Derived in
 * SQL from this name (hashtextextended) so no magic number needs coordinating.
 */
const MIGRATION_ADVISORY_LOCK_NAME = 'mandrel:migration-runner';

/** A file above TRANSACTIONAL_LEDGER_ABOVE must not manage its own transaction. */
const OWN_TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION|END)\s*;/im;

/** A dollar-quoted string ($$...$$ or $tag$...$tag$): a function body, not top-level statements. */
const DOLLAR_QUOTED_BODY = /\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/g;

/**
 * Whether a migration's top-level statements manage their own transaction. Dollar-quoted
 * bodies are skipped: a plpgsql function ends in `END;`, which is not a transaction control.
 */
function managesOwnTransaction(sql: string): boolean {
  return OWN_TRANSACTION_CONTROL.test(sql.replace(DOLLAR_QUOTED_BODY, '$$$$'));
}

export interface MigrationRunnerOptions {
  /** Directory of *.sql migrations. Default: <mcp-server>/database/migrations. */
  migrationsPath?: string;
  /** Override of BASELINE_THROUGH (tests only; production uses the constant). */
  baselineThrough?: number;
  /** Override of the advisory lock name (tests only). */
  advisoryLockName?: string;
  /** Pool to run against. Default: the shared application pool. */
  pool?: Pool;
}

/**
 * Real Postgres error text. The application pool redacts driver errors into an
 * opaque "[DATASTORE_ERROR] … (ref: …)" for tool callers; a migration operator needs
 * the actual SQLSTATE and message, so unwrap the original cause.
 */
export function describeMigrationError(error: unknown): string {
  const cause = isDatastoreError(error) ? error.internal.cause : error;
  const c = cause as { code?: unknown; message?: unknown; detail?: unknown; hint?: unknown; where?: unknown } | null | undefined;
  const message = typeof c?.message === 'string' ? c.message : String(cause);
  const parts = [`${typeof c?.code === 'string' ? `[${c.code}] ` : ''}${message}`];
  if (typeof c?.detail === 'string') parts.push(`DETAIL: ${c.detail}`);
  if (typeof c?.hint === 'string') parts.push(`HINT: ${c.hint}`);
  if (typeof c?.where === 'string') parts.push(`WHERE: ${c.where}`);
  return parts.join('\n   ');
}

class MigrationRunner {
  private migrationsPath: string;
  private baselineThrough: number;
  private lockName: string;
  private db: Pool;

  constructor(options: MigrationRunnerOptions = {}) {
    this.migrationsPath = options.migrationsPath ?? path.join(__dirname, '..', 'database', 'migrations');
    this.baselineThrough = options.baselineThrough ?? BASELINE_THROUGH;
    this.lockName = options.advisoryLockName ?? MIGRATION_ADVISORY_LOCK_NAME;
    this.db = options.pool ?? db;
  }

  /**
   * Take the run-wide advisory lock on a DEDICATED connection (session-level: held
   * until released or the connection dies). Blocks while another run holds it.
   * Everything else in the run — fresh detection included — happens AFTER this, so
   * two concurrent runs can never both see the same "pending" set.
   */
  private async acquireRunLock(): Promise<PoolClient> {
    const client = await this.db.connect();
    try {
      const probe = await client.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS got', [this.lockName]
      );
      if (probe.rows[0]?.got !== true) {
        console.log('⏳ Another migration run holds the lock — waiting for it to finish...');
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [this.lockName]);
      }
      return client;
    } catch (error) {
      client.release(true);
      throw error;
    }
  }

  private async releaseRunLock(client: PoolClient): Promise<void> {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [this.lockName]);
      client.release();
    } catch {
      // Unlock failed (connection gone): destroying the connection drops the session lock.
      client.release(true);
    }
  }

  /** Highest migration_number recorded in the ledger, or null when it is empty. */
  private async highestAppliedNumber(): Promise<number | null> {
    const r = await this.db.query('SELECT MAX(migration_number) AS max FROM _aidis_migrations');
    const max = r.rows[0]?.max;
    return max === null || max === undefined ? null : Number(max);
  }

  /**
   * Rollback visibility: when the ledger's highest migration_number is GREATER than the
   * highest-numbered file this image ships, the database is ahead of the image (an older
   * image started against a newer database). Log exactly ONE warning naming both numbers
   * and carry on — never refuses, never throws, never writes the ledger. Silent when the
   * image ships no numbered file (no "highest shipped" number to name).
   */
  private async warnIfDatabaseAhead(allMigrations: Migration[]): Promise<void> {
    if (allMigrations.length === 0) return;
    const highestShipped = Math.max(...allMigrations.map(m => m.number));
    const highestApplied = await this.highestAppliedNumber();
    if (highestApplied !== null && highestApplied > highestShipped) {
      console.warn(
        `⚠️ database is ahead of this image: highest applied migration ${highestApplied}, ` +
        `highest shipped ${highestShipped} — running in rollback mode`
      );
    }
  }

  /**
   * A non-fresh DB whose highest applied migration is below BASELINE_THROUGH would be
   * silently stranded by a baseline squash (the pending loop runs only files missing
   * from the ledger, so the folded-away migrations would never run). Refuse loudly.
   * Hole-filling above the baseline and DBs at/above it are unaffected.
   */
  private async assertNotBelowBaseline(): Promise<void> {
    const highest = await this.highestAppliedNumber();
    if (highest === null || highest < this.baselineThrough) {
      throw new Error(
        `Refusing to migrate: this database's highest applied migration is ` +
        `${highest === null ? 'none (empty ledger)' : String(highest).padStart(3, '0')}, ` +
        `below BASELINE_THROUGH (${String(this.baselineThrough).padStart(3, '0')}). ` +
        `Migrations up to BASELINE_THROUGH are folded into ${BASELINE_FILE} and are no longer ` +
        `run individually, so this database cannot be brought forward by this runner. ` +
        `Migrate it with an older release up to BASELINE_THROUGH first, or rebuild it from the baseline.`
      );
    }
  }

  /**
   * Whether the _aidis_migrations tracking table already exists. Its absence is
   * how we detect a brand-new, never-provisioned database (fresh-volume boot).
   */
  private async migrationsTableExists(): Promise<boolean> {
    const result = await this.db.query(
      "SELECT to_regclass('public._aidis_migrations') IS NOT NULL AS exists"
    );
    return result.rows[0]?.exists === true;
  }

  /**
   * Create migrations tracking table if it doesn't exist.
   *
   * NOTE: on a fresh DB the baseline (000_baseline_through_132.sql) creates the real
   * prod _aidis_migrations (with its sequence/PK/unique/index) itself, so this
   * is only used on the NON-fresh path (existing DBs that predate the baseline,
   * or as a no-op safety net). The IF NOT EXISTS guards keep it harmless.
   */
  private async createMigrationsTable(): Promise<void> {
    const sql = `
      CREATE TABLE IF NOT EXISTS _aidis_migrations (
        id SERIAL PRIMARY KEY,
        filename VARCHAR(255) NOT NULL UNIQUE,
        migration_number INTEGER NOT NULL,
        applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        checksum VARCHAR(64)
      );

      CREATE INDEX IF NOT EXISTS idx_migrations_number
      ON _aidis_migrations(migration_number);
    `;

    await this.db.query(sql);
    console.log('✅ Migration tracking table ready');
  }

  /**
   * Record a migration filename as applied WITHOUT running its SQL (used to
   * "stamp" the historical incremental migrations after the consolidated
   * baseline has been installed on a fresh DB, so they never run on top of it).
   */
  private async stampMigration(migration: Migration): Promise<void> {
    await this.db.query(
      `INSERT INTO _aidis_migrations (filename, migration_number, checksum)
       VALUES ($1, $2, $3)
       ON CONFLICT (filename) DO NOTHING`,
      [migration.filename, migration.number, migration.checksum]
    );
  }

  /**
   * Stamp the consolidated baseline plus every historical incremental
   * migration up to BASELINE_THROUGH as already-applied, WITHOUT running any of
   * their SQL. This is the bookkeeping half of a rebaseline: it tells the pending
   * loop that 000..BASELINE_THROUGH are already represented in the live schema so
   * they are never re-run on top of it.
   *
   * Shared by BOTH the fresh path (after applyBaseline installs the schema) and
   * the non-fresh self-heal path (where the schema is already present from an
   * older/renumbered lineage and we only need to reconcile the tracker).
   *
   * Idempotent (ON CONFLICT (filename) DO NOTHING via stampMigration). Returns the
   * set of filenames now considered applied so the caller can skip them.
   */
  private async stampBaselineAndHistoricals(allMigrations: Migration[]): Promise<Set<string>> {
    const baseline = allMigrations.find(m => m.filename === BASELINE_FILE);
    if (!baseline) {
      throw new Error(
        `Baseline ${BASELINE_FILE} is missing from ${this.migrationsPath}. ` +
        `Cannot stamp the rebaseline.`
      );
    }

    const stamped = new Set<string>();
    await this.stampMigration(baseline);
    stamped.add(baseline.filename);

    const superseded = allMigrations.filter(
      m => m.filename !== BASELINE_FILE && m.number <= this.baselineThrough
    );
    for (const m of superseded) {
      await this.stampMigration(m);
      stamped.add(m.filename);
    }
    console.log(
      `📌 Stamped baseline + ${superseded.length} historical migrations ` +
      `(<= ${String(this.baselineThrough).padStart(3, '0')}) as applied.`
    );

    return stamped;
  }

  /**
   * Fresh-DB rebaseline path: apply the consolidated baseline, then stamp the
   * baseline itself plus every historical migration up to BASELINE_THROUGH as
   * already-applied. Returns the set of filenames now considered applied so the
   * caller can skip them in the normal pending loop.
   */
  private async applyBaseline(allMigrations: Migration[]): Promise<Set<string>> {
    const baseline = allMigrations.find(m => m.filename === BASELINE_FILE);
    if (!baseline) {
      throw new Error(
        `Fresh database detected but baseline ${BASELINE_FILE} is missing from ` +
        `${this.migrationsPath}. Cannot provision schema.`
      );
    }

    console.log(`🌱 Fresh database detected — installing consolidated baseline: ${BASELINE_FILE}`);
    await this.db.query(baseline.content);
    console.log(`✅ Baseline schema installed`);

    // The baseline itself creates the real _aidis_migrations table but does not
    // insert its own tracking row, so stamp it now (and any file numbered
    // <= BASELINE_THROUGH that is still in the tree; none is shipped any more).
    return this.stampBaselineAndHistoricals(allMigrations);
  }

  /**
   * Non-fresh SELF-HEAL: detect an EXISTING database that predates the rebaseline
   * — it already carries the baseline schema (from an older/renumbered migration
   * lineage) but does NOT have the baseline file recorded in
   * _aidis_migrations. Without this, the pending loop would treat the baseline as
   * pending and run it against a populated DB → `CREATE TABLE … already exists` →
   * crash-loop the service (the exact failure that bit prod; see a past incident).
   *
   * Detection requires ALL of these conditions (precise — no false positives):
   *   1. Non-fresh path (caller only invokes this when _aidis_migrations exists).
   *   2. BASELINE_FILE is NOT already recorded in _aidis_migrations.
   *   2b. The ledger's highest applied number is >= BASELINE_THROUGH.
   *   3. The DB already carries the baseline schema — verified by confirming a
   *      small robust set of core app tables all exist (projects, contexts,
   *      sessions, admin_users). If they exist, this is a populated pre-baseline
   *      DB, not a blank one.
   *
   * When all hold, stamp 000 + every migration <= BASELINE_THROUGH (the same
   * bookkeeping the fresh path does) WITHOUT running the baseline SQL, then let
   * the normal pending loop apply only genuinely-new migrations (above BASELINE_THROUGH).
   *
   * Returns the set of filenames it stamped (empty if self-heal did not fire).
   */
  private async selfHealPreBaselineDb(
    appliedMigrations: Set<string>,
    allMigrations: Migration[]
  ): Promise<Set<string>> {
    // Condition 2: baseline already stamped → already-baselined instance → no-op.
    if (appliedMigrations.has(BASELINE_FILE)) {
      return new Set<string>();
    }

    // The caller (runMigrations) has already refused a database below the cutoff, so by
    // here the ledger reaches BASELINE_THROUGH; that ordering is the only guard.

    // Condition 3: does the DB already carry the baseline schema? Check a small,
    // robust set of core app tables. to_regclass() returns NULL when absent.
    const coreTables = [
      'public.projects',
      'public.contexts',
      'public.sessions',
      'public.admin_users',
    ];
    const probe = await this.db.query(
      `SELECT ${coreTables
        .map((_, i) => `to_regclass($${i + 1}) IS NOT NULL AS t${i}`)
        .join(', ')}`,
      coreTables
    );
    const hasBaselineSchema = coreTables.every((_, i) => probe.rows[0]?.[`t${i}`] === true);

    if (!hasBaselineSchema) {
      // Non-fresh but core tables absent → genuinely-blank-ish DB. Do NOT auto-
      // stamp; that would hide a real missing-schema situation. Let the normal
      // pending loop handle it.
      return new Set<string>();
    }

    console.log(
      `🩹 Self-heal: existing DB predates the rebaseline — core schema present but ` +
      `${BASELINE_FILE} not stamped. Stamping baseline + historicals (without ` +
      `running the baseline SQL) to reconcile the tracker.`
    );
    const stamped = await this.stampBaselineAndHistoricals(allMigrations);
    console.log(
      `✅ Self-heal complete: ${stamped.size} filenames stamped; baseline SQL was NOT re-run.`
    );
    return stamped;
  }

  /**
   * Get list of migration files
   */
  private async getMigrationFiles(): Promise<Migration[]> {
    const files = await fs.readdir(this.migrationsPath);
    const migrations: Migration[] = [];

    for (const filename of files) {
      if (filename.endsWith(MIGRATION_FILE_SUFFIX)) {
        const filepath = path.join(this.migrationsPath, filename);
        const bytes = await fs.readFile(filepath);
        const content = bytes.toString('utf-8');
        
        // Extract migration number from filename (e.g., "001_create_projects.sql" -> 1)
        const numberMatch = filename.match(/^(\d+)/);
        const number = numberMatch ? parseInt(numberMatch[1]) : 0;
        
        migrations.push({ filename, content, number, checksum: sha256Hex(bytes) });
      }
    }

    // Equal numbers (115 / 115a) tie-break by filename, so order never depends on readdir order.
    return migrations.sort(
      (a, b) => a.number - b.number || (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0)
    );
  }

  /**
   * Get list of already applied migrations
   */
  private async getAppliedMigrations(): Promise<Set<string>> {
    const result = await this.db.query(
      'SELECT filename FROM _aidis_migrations ORDER BY migration_number'
    );
    
    return new Set(result.rows.map(row => row.filename));
  }

  /**
   * Apply a single migration. Files numbered above TRANSACTIONAL_LEDGER_ABOVE run in
   * one transaction with their ledger row; older files keep today's execution.
   */
  private async applyMigration(migration: Migration): Promise<void> {
    console.log(`🔄 Applying migration: ${migration.filename}`);

    try {
      if (migration.number > TRANSACTIONAL_LEDGER_ABOVE) {
        await this.applyMigrationAtomically(migration);
      } else {
        await this.db.query(migration.content);
        await this.db.query(
          'INSERT INTO _aidis_migrations (filename, migration_number, checksum) VALUES ($1, $2, $3)',
          [migration.filename, migration.number, migration.checksum]
        );
      }

      console.log(`✅ Applied migration: ${migration.filename}`);
    } catch (error) {
      console.error(`❌ Failed to apply migration: ${migration.filename}`);
      console.error(`   ${describeMigrationError(error)}`);
      throw error;
    }
  }

  private async applyMigrationAtomically(migration: Migration): Promise<void> {
    if (managesOwnTransaction(migration.content)) {
      throw new Error(
        `${migration.filename} is numbered above ${TRANSACTIONAL_LEDGER_ABOVE}, so the runner wraps it ` +
        `in its own transaction with the ledger row; it must not contain BEGIN/COMMIT/ROLLBACK.`
      );
    }
    const client = await this.db.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(migration.content);
      await client.query(
        'INSERT INTO _aidis_migrations (filename, migration_number, checksum) VALUES ($1, $2, $3)',
        [migration.filename, migration.number, migration.checksum]
      );
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true; // connection unusable: discard it rather than return it to the pool
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  /**
   * Boot-time drift check: for every ledger row with a non-null checksum whose file is present,
   * recompute the file's sha256 and print ONE warning line per mismatch (file + both hashes).
   * Never fails the run — an edited released migration must not stop boot. Null-checksum rows
   * (applied before checksums existed) are left alone.
   */
  private async warnOnChecksumMismatches(allMigrations: Migration[]): Promise<void> {
    try {
      const byName = new Map(allMigrations.map(m => [m.filename, m.checksum]));
      const rows = await this.db.query(
        'SELECT filename, checksum FROM _aidis_migrations WHERE checksum IS NOT NULL ORDER BY migration_number, filename'
      );
      for (const row of rows.rows) {
        const current = byName.get(row.filename);
        if (current !== undefined && current !== row.checksum) {
          console.warn(
            `⚠️ Migration checksum mismatch: ${row.filename} ledger=${row.checksum} file=${current} ` +
            `(a released migration was edited after it was applied)`
          );
        }
      }
    } catch (error) {
      console.warn(`⚠️ Migration checksum check skipped: ${describeMigrationError(error)}`);
    }
  }

  /**
   * Run all pending migrations
   */
  async runMigrations(): Promise<void> {
    console.log('🚀 Starting AIDIS database migrations...\n');

    let lockClient: PoolClient | undefined;
    try {
      // Initialize database connection
      await initializeDatabase();

      // Serialise concurrent runs for the WHOLE run (fresh detection through the last ledger write).
      lockClient = await this.acquireRunLock();

      // Detect a fresh (never-provisioned) database BEFORE creating any tracking
      // table, so we can install the consolidated baseline on the fresh path.
      const isFreshDb = !(await this.migrationsTableExists());

      // Get all migration files up front (needed by both the fresh and normal paths).
      const allMigrations = await this.getMigrationFiles();

      if (isFreshDb) {
        // Fresh DB: install the baseline and stamp its ledger row; migrations above
        // BASELINE_THROUGH then run as pending.
        await this.applyBaseline(allMigrations);
      } else {
        // Existing DB: ensure the tracking table exists (no-op if it already
        // does) and proceed with the normal incremental path. An already-
        // baselined DB will have 000..BASELINE_THROUGH stamped, so they're skipped.
        await this.createMigrationsTable();

        // Refuse a DB the baseline squash would strand (see assertNotBelowBaseline).
        // This runs BEFORE the self-heal: the self-heal stamps every file numbered
        // <= BASELINE_THROUGH without running it, so a database below the cutoff must
        // be refused while its ledger is still untouched.
        await this.assertNotBelowBaseline();

        // SELF-HEAL: an existing DB at/above BASELINE_THROUGH whose ledger lacks the
        // baseline file's own row (it was migrated by a release that shipped the
        // incremental files, not this baseline). Stamp the baseline + <= BASELINE_THROUGH
        // (without running the baseline SQL) so the pending loop below doesn't run the
        // baseline against a populated DB and crash-loop the service. No-op on
        // already-baselined or blank DBs (see method doc).
        const currentApplied = await this.getAppliedMigrations();
        await this.selfHealPreBaselineDb(currentApplied, allMigrations);
      }

      // Get list of already applied migrations (now includes anything just stamped).
      const appliedMigrations = await this.getAppliedMigrations();

      await this.warnOnChecksumMismatches(allMigrations);
      await this.warnIfDatabaseAhead(allMigrations);

      console.log(`📋 Found ${allMigrations.length} migration files`);
      console.log(`📋 ${appliedMigrations.size} migrations already applied\n`);

      // Find pending migrations (e.g. 043+ on a fresh build, or any genuinely
      // unapplied file on an existing instance).
      const pendingMigrations = allMigrations.filter(
        migration => !appliedMigrations.has(migration.filename)
      );
      
      if (pendingMigrations.length === 0) {
        console.log('✅ All migrations are up to date!');
        return;
      }
      
      console.log(`🔄 Applying ${pendingMigrations.length} pending migrations:\n`);
      
      // Apply each pending migration
      for (const migration of pendingMigrations) {
        await this.applyMigration(migration);
      }
      
      console.log('\n🎉 All migrations completed successfully!');
      
      // Show final status
      const finalCount = await this.db.query('SELECT COUNT(*) as count FROM _aidis_migrations');
      console.log(`📊 Total migrations applied: ${finalCount.rows[0].count}`);
      
    } catch (error) {
      console.error(`\n❌ Migration failed: ${describeMigrationError(error)}`);
      throw error;
    } finally {
      if (lockClient) await this.releaseRunLock(lockClient);
    }
  }
}

// Run migrations if this script is executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const runner = new MigrationRunner();
  runner.runMigrations()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}

export { MigrationRunner };
