/**
 * BACKFILL DECLARED LIMBS — materialise `declared_limbs` for records that already exist.
 * BRANCH-1 (an earlier decision Phase 1).
 *
 * WHY THIS IS PART OF THE SAME CHANGE, NOT A FOLLOW-UP
 * The precision this build rests on (P 0.756) was measured on EXISTING records. A
 * write-time-only hook leaves every record written before today with no limbs — which
 * makes every one of them unassignable, therefore terminal under Phase 2, therefore
 * branches collapse toward depth-1 on the day the flag goes on. The measured number would
 * be unreachable and nobody would be able to tell why.
 *
 * IDENTICAL MAPPING TO THE WRITE PATH — the same discipline backfillTypedEdges.ts states
 * and for the same reason: this file contains NO derivation logic. It selects rows, calls
 * the same `composeLimbBody` + `deriveDeclaredLimbs` the handlers call, and writes the
 * result. A backfilled row is therefore byte-identical to the same row written today.
 * The only difference is the RESOLVER: the write path loads the handful of id8s one record
 * names, while the backfill loads the whole node table ONCE (~14k rows) and resolves in
 * memory — 10,000 records × 3 index lookups is the wrong shape for a batch job. Both go
 * through `buildId8Resolver`, so the ambiguity rule cannot differ between them.
 *
 * RE-RUNNABLE AND IDEMPOTENT: it recomputes from each record's CURRENT tags and prose and
 * overwrites. Running it twice produces the same values; running it after an edit corrects
 * the row. `--only-missing` restricts it to rows that have never been derived (NULL).
 */

import type { Pool } from 'pg';
import { db, initializeDatabase } from '../config/database.js';
import { DECLARED_LIMBS_CONFIG, LIMB_TAG_PATTERN } from '../config/declaredLimbsConfig.js';
import {
  BACKFILL_SOURCE_TYPES,
  readBackfillPage,
  readProjectIdsByName,
  readResolverUniverse,
  writeBackfillPage,
} from '../repos/declaredLimbsRepo.js';
import {
  buildId8Resolver,
  collectNamedId8s,
  composeLimbBody,
  deriveDeclaredLimbs,
  type Id8Resolver,
  type LimbResolvableType,
} from './declaredLimbs.js';

/**
 * The census the decision pre-registered, per record kind. It is what acceptance is judged
 * on and it is the ADOPTION instrument: the split between "the writer tagged it" and "the
 * writer only named an id in prose" is the measurement that killed the tags-only shortcut,
 * so it is reported every run rather than recomputed by hand later.
 */
export interface LimbCensus {
  /** Rows considered. */
  scanned: number;
  /** Carries at least one `task:`/`decision:`/`epic:` tag (whether or not it resolves). */
  limbTagPresent: number;
  /** No limb tag, but at least one id8 in the prose resolved to a limb root. */
  bodyId8NoTag: number;
  /** Neither — the writer left nothing to place this record by. Terminal under Phase 2. */
  neither: number;
  /** Rows whose derived limb set is non-empty. */
  withLimbs: number;
  /** Rows whose derived limb set is empty (DERIVED, declares nothing — not "not derived"). */
  empty: number;
  /** Total 8-hex mentions dropped because the prefix matched more than one record. */
  ambiguousDrops: number;
  /** Rows carrying at least one ambiguous drop. */
  rowsWithAmbiguousDrops: number;
}

export interface DeclaredLimbsBackfillStats {
  resolverNodes: number;
  perType: Record<LimbResolvableType, LimbCensus>;
  rowsWritten: number;
  errors: Array<{ recordType: string; id: string; error: string }>;
}

export interface DeclaredLimbsBackfillOptions {
  /** Compute and report, write nothing. */
  dryRun?: boolean;
  /** Restrict the rows UPDATED to one project by name. The resolver stays global. */
  projectName?: string;
  /** Only touch rows that have never been derived (`declared_limbs IS NULL`). */
  onlyMissing?: boolean;
  /** Restrict to rows created at/after this ISO timestamp (census population control). */
  createdAtFrom?: string;
  pool?: Pool;
}

function emptyCensus(): LimbCensus {
  return {
    scanned: 0,
    limbTagPresent: 0,
    bodyId8NoTag: 0,
    neither: 0,
    withLimbs: 0,
    empty: 0,
    ambiguousDrops: 0,
    rowsWithAmbiguousDrops: 0,
  };
}

/** Load id + type for EVERY record, the resolution universe (see declaredLimbs.loadId8Rows). */
async function loadResolverUniverse(pool: Pool): Promise<Id8Resolver & { size: number }> {
  const rows = await readResolverUniverse(pool);
  const resolver = buildId8Resolver(rows);
  return { ...resolver, size: rows.length };
}

/**
 * Run the backfill against the DB the process is pointed at. Returns honest counts:
 * `rowsWritten` is 0 on a dry run and the census is computed either way.
 */
export async function runDeclaredLimbsBackfill(
  opts: DeclaredLimbsBackfillOptions = {}
): Promise<DeclaredLimbsBackfillStats> {
  const dryRun = opts.dryRun === true;
  const pool = opts.pool ?? db;
  if (!opts.pool) await initializeDatabase();

  const resolver = await loadResolverUniverse(pool);

  const stats: DeclaredLimbsBackfillStats = {
    resolverNodes: resolver.size,
    perType: { context: emptyCensus(), task: emptyCensus(), decision: emptyCensus() },
    rowsWritten: 0,
    errors: [],
  };

  let projectId: string | null = null;
  if (opts.projectName) {
    const ids = await readProjectIdsByName(pool, opts.projectName);
    if (ids.length !== 1) {
      throw new Error(
        `--project ${opts.projectName} resolved to ${ids.length} projects; refusing to guess`
      );
    }
    projectId = ids[0];
  }

  const batchSize = DECLARED_LIMBS_CONFIG.backfillBatchSize;

  for (const type of BACKFILL_SOURCE_TYPES) {
    const census = stats.perType[type];

    // KEYSET pagination on the primary key: stable under concurrent writes and never
    // re-reads a page, unlike OFFSET.
    let lastId = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page = await readBackfillPage(pool, type, {
        lastId,
        projectId,
        onlyMissing: opts.onlyMissing === true,
        createdAtFrom: opts.createdAtFrom,
        batchSize,
      });
      if (page.length === 0) break;
      lastId = page[page.length - 1].id;

      const writes: Array<{ id: string; limbs: string[]; drops: number }> = [];
      for (const row of page) {
        try {
          const tags: string[] = row.tags ?? [];
          const body = composeLimbBody(type, row);
          const derived = deriveDeclaredLimbs({ id: row.id, type, body, tags }, resolver);

          census.scanned++;
          const hasLimbTag = tags.some(t => LIMB_TAG_PATTERN.test(String(t).trim()));
          const bodyResolves = collectNamedId8s({ id: row.id, type, body, tags }).bodyId8s.some(
            id8 => resolver.resolve(id8).kind === 'limbRoot'
          );
          if (hasLimbTag) census.limbTagPresent++;
          else if (bodyResolves) census.bodyId8NoTag++;
          else census.neither++;

          if (derived.limbs.length > 0) census.withLimbs++;
          else census.empty++;
          census.ambiguousDrops += derived.ambiguousDrops;
          if (derived.ambiguousDrops > 0) census.rowsWithAmbiguousDrops++;

          writes.push({ id: row.id, limbs: derived.limbs, drops: derived.ambiguousDrops });
        } catch (e) {
          stats.errors.push({ recordType: type, id: row.id, error: (e as Error)?.message ?? 'error' });
        }
      }

      if (!dryRun && writes.length > 0) {
        // One statement per page: UPDATE … FROM (unnest) rather than N round-trips.
        // uuid[] per row cannot be unnested as a 2-D array (Postgres arrays are
        // rectangular), so each row's set travels as its literal text form and is cast.
        stats.rowsWritten += await writeBackfillPage(
          pool,
          type,
          writes.map(w => w.id),
          writes.map(w => `{${w.limbs.join(',')}}`),
          writes.map(w => w.drops)
        );
      }
    }
  }

  return stats;
}

/** Pretty-print the stats (used by the CLI runner). */
export function formatDeclaredLimbsStats(
  stats: DeclaredLimbsBackfillStats,
  dryRun: boolean
): string {
  const lines = [`\n🌿 Declared-limbs backfill${dryRun ? ' (DRY RUN — nothing written)' : ''}`];
  lines.push(`   Resolver universe: ${stats.resolverNodes} nodes`);
  for (const type of Object.keys(stats.perType) as LimbResolvableType[]) {
    const c = stats.perType[type];
    if (c.scanned === 0) continue;
    lines.push(`   ── ${type} ──`);
    lines.push(`      scanned .............. ${c.scanned}`);
    lines.push(`      limb TAG present ..... ${c.limbTagPresent}`);
    lines.push(`      id8 in BODY, no tag .. ${c.bodyId8NoTag}`);
    lines.push(`      NEITHER .............. ${c.neither}`);
    lines.push(`      derived non-empty .... ${c.withLimbs}`);
    lines.push(`      derived empty ........ ${c.empty}`);
    lines.push(`      ambiguous drops ...... ${c.ambiguousDrops} (on ${c.rowsWithAmbiguousDrops} rows)`);
  }
  lines.push(`   Rows ${dryRun ? 'WOULD write' : 'written'}: ${stats.rowsWritten}`);
  if (stats.errors.length > 0) {
    lines.push(`   ⚠️  Per-row errors: ${stats.errors.length}`);
    for (const err of stats.errors.slice(0, 10)) {
      lines.push(`      - ${err.recordType} ${err.id}: ${err.error}`);
    }
  }
  return lines.join('\n');
}
