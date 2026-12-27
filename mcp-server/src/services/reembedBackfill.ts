/**
 * Re-embed backfill CORE.
 *
 * The testable engine behind scripts/reembed-gemma.ts (a thin CLI wrapper). Re-embeds
 * contexts + technical_decisions through the CURRENTLY-SELECTED embedder
 * (embeddingConfig.activeEmbedder()) into that embedder's column (activeEmbeddingColumn()). Lives
 * in src/ (not scripts/) so the CI gate's vitest suite can exercise the REAL logic — the
 * --force --project scope guard in particular (Reviewer finding 2).
 *
 * DESIGN: config-driven (no hardcoded model/dim/column); embed text mirrors the store path
 * EXACTLY (buildContextEmbeddingText / buildDecisionEmbeddingText); idempotent + resumable
 * (default: only rows that NEED an embedding — see needsReembedSql below: a NULL column OR a
 * DEGENERATE zero-norm vector, which is NOT NULL but uncomparable); dry-run unless apply=true.
 */
import type { Pool } from 'pg';
import { db } from '../config/database.js';
import { embeddingService } from '../services/embedding.js';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';
import { degenerateEmbeddingSql } from './embedding/degenerate.js';
import { buildContextEmbeddingText } from './embedding/contextEmbeddingText.js';
import { hashEmbedText, CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE } from './contextEmbedHash.js';
import { buildDecisionEmbeddingText } from './embedding/decisionEmbeddingText.js';
import { buildTaskEmbeddingTextFromRow } from './embedding/taskEmbeddingText.js';
import {
  readReembedPage,
  countReembedRows,
  updateVectorWithHashes,
  updateVector,
  countStaleUnknown,
  findProjectIdById,
  findProjectIdByName,
} from '../repos/reembedRepo.js';
import { isDeterministicEmbedFailure, type ReembedBackoff } from './reembedBackoff.js';

export interface BackfillArgs {
  apply: boolean;
  force: boolean;
  batchSize: number;
  project?: string;
  allProjects: boolean;
  understandTarget: boolean;
  /**
   * Per-row retry backoff. The self-heal worker passes its ledger so a row
   * that keeps failing is not retried every sweep; the one-shot CLI omits it.
   */
  backoff?: ReembedBackoff;
  /**
   * Per-run row cap (W1.6): the most rows this run attempts, oldest-first (backfillAllTables shares
   * ONE budget across tables). Rows in backoff do not consume it. Omitted = uncapped (the CLI).
   */
  maxRows?: number;
}

export interface BackfillStats {
  total: number;
  done: number;
  failed: number;
  /** Selected rows skipped this run because they are in retry backoff (worker only). */
  deferred: number;
  /** Rows in the needs-reembed set when the run started (== total unless capped by maxRows). */
  needing: number;
  /**
   * Rows STILL stale-or-unknown after the run (hash-pair tables, apply runs only; else 0) — the
   * drain gauge the worker logs so the backlog's fall is visible sweep over sweep.
   */
  staleUnknownRemaining: number;
}

const COL = activeEmbeddingColumn(); // trusted identifier from config (never user input)

/**
 * THE "needs re-embedding" PREDICATE — the single gate that decides whether a row is
 * already embedded. Read by the CLI backfill AND by the self-heal worker (reembedWorker
 * runs this engine with force:false), so it is the one place that definition exists.
 *
 * A NULL column is the classic needs-embed marker. It is NOT the only one: a DEGENERATE
 * (zero-norm) vector is NOT NULL and so satisfied the old `IS NULL` gate forever, while
 * being invisible to semantic recall (pgvector similarity against it is NaN) — measured on
 * a real ci_* DB, a zero-vector row and a NULL row in the same project, and
 * the old heal set contained ONLY the NULL row. A vector that cannot be compared to anything
 * is not an embedding, so it belongs in the heal set. The degeneracy test itself is defined
 * once in services/embedding/degenerate.ts (alongside its JS twin, which is what stops a new
 * one being written) — never spelled out here.
 */
export function needsReembedSql(spec?: Pick<BackfillTableSpec, 'hasHashColumns'>): string {
  const base = `${COL} IS NULL OR ${degenerateEmbeddingSql(COL)}`;
  // W1.6: tables carrying the hash pair ALSO heal STALE and UNKNOWN rows (content_hash vs embedded_hash).
  return spec?.hasHashColumns ? `(${base} OR ${CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE})` : `(${base})`;
}
// COST NOTE (Reviewer N2): the degeneracy half of this predicate is NON-SARGABLE — it computes
// a per-row inner product over the full vector, so this WHERE is a sequential scan plus one
// N-dimensional dot product per row on every sweep. At the current corpus (~8k contexts, 768-d)
// that is negligible next to the re-embedding itself, which is why it is not indexed. It is
// linear in rows × dimensions, so it will NOT stay negligible at 10× — if that lands, the fix is
// a partial/expression index or a persisted `embedding_degenerate` boolean maintained on write,
// NOT a weaker predicate. This is a deliberate cost, not an oversight.

/** Build the row-selection WHERE. The force term is a SINGLE grouped predicate so that
 * `--force --project=X` stays scoped to X: without the parens, `col IS NULL OR TRUE AND
 * project_id=$n` binds AND tighter than OR → every project would match (finding 2). */
function buildWhere(spec: BackfillTableSpec, force: boolean, projectFilter: string | null, params: any[]): string {
  const where = [`(${force ? 'TRUE' : needsReembedSql(spec)})`];
  if (projectFilter) { params.push(projectFilter); where.push(`project_id = $${params.length}`); }
  return where.join(' AND ');
}

/**
 * ── THE BACKFILL REGISTRY (S4) ────────────────────────────────────────────
 *
 * ONE spec per embedded table. Everything that varies between tables lives HERE; everything
 * that does not lives in backfillTable() below, ONCE.
 *
 * WHY A REGISTRY REPLACED THE HAND-WRITTEN PER-TABLE FUNCTIONS: `backfillContexts` and
 * `backfillDecisions` were two ~25-line bodies that differed only in a SELECT list, an ORDER
 * BY and a text builder — and were IDENTICAL in the parts that are easy to get wrong (the
 * scoped WHERE, the dry-run branch, the per-row try/catch, the progress cadence, the stats).
 * Adding `tasks` as a third copy would have made three chances for those to drift. The
 * measured shape of this class of bug is already in this file: the `--force --project` scope
 * bug (finding 2) was a WHERE-clause defect, and a third copy is a third place to reintroduce
 * it. Now the WHERE is built in exactly one place and every table gets it.
 *
 * THE REGISTRY IS ALSO THE COVERAGE CONTRACT. The CLI (scripts/reembed-gemma.ts) and the
 * self-heal worker (services/reembedWorker.ts) both ITERATE this array rather than naming
 * tables — so a table that is registered is backfilled AND healed, and a table that is not
 * registered is neither. There is no third list to keep in sync.
 *
 * ADDING A TABLE: add a spec here. That is the whole edit. The table must (a) have the active
 * embedding column (`activeEmbeddingColumn()` — both `embedding` and `embedding_gemma` per
 * migration 088 / 056) and (b) have a `project_id` column, which the optional --project scope
 * filters on.
 */
export interface BackfillTableSpec {
  /** Stable key used in CLI output, worker logs and tests. */
  key: string;
  /** Physical table name. Trusted (source-code literal), interpolated into SQL. */
  table: string;
  /** Plural human label for progress/summary lines. */
  label: string;
  /** Column list this table's text builder needs, plus `id`. */
  selectColumns: string;
  /** Deterministic, oldest-first ordering so an interrupted run resumes sensibly. */
  orderBy: string;
  /** Row -> the EXACT text the write path would embed for that row. */
  buildText: (row: any) => string;
  /**
   * True when the table carries the content_hash/embedded_hash staleness pair (migration 122;
   * contexts only so far). The loop then stamps embedded_hash with the hash of the text it just
   * embedded, in the SAME statement as the vector, and fills content_hash when it was unknown.
   */
  hasHashColumns?: boolean;
}

export const BACKFILL_TABLES: BackfillTableSpec[] = [
  {
    key: 'contexts',
    table: 'contexts',
    label: 'contexts',
    hasHashColumns: true,
    selectColumns: 'id, project_id, context_type, content, tags',
    orderBy: 'created_at ASC',
    buildText: (row) =>
      buildContextEmbeddingText(row.context_type, row.tags || [], String(row.content ?? '')),
  },
  {
    key: 'decisions',
    table: 'technical_decisions',
    label: 'decisions',
    selectColumns:
      'id, decision_type, title, description, rationale, problem_statement, success_criteria, tags',
    orderBy: 'decision_date ASC',
    buildText: (row) =>
      buildDecisionEmbeddingText({
        decisionType: row.decision_type,
        title: row.title,
        description: row.description,
        rationale: row.rationale,
        problemStatement: row.problem_statement,
        successCriteria: row.success_criteria,
        tags: row.tags || [],
      }),
  },
  {
    // TASKS (S7) — the source smart_search has listed since commit 1 and never
    // had embeddings for. Registered here AFTER migration 088 adds the columns; the text is
    // built by the SAME function the write path uses, so a backfilled row and a freshly
    // written row are byte-identical inputs to the embedder.
    key: 'tasks',
    table: 'tasks',
    label: 'tasks',
    selectColumns: 'id, project_id, type, priority, tags, title, description',
    orderBy: 'created_at ASC',
    buildText: (row) => buildTaskEmbeddingTextFromRow(row),
  },
];

/** Look a spec up by key. Throws on an unknown key rather than silently backfilling nothing. */
export function backfillSpec(key: string): BackfillTableSpec {
  const spec = BACKFILL_TABLES.find((t) => t.key === key);
  if (!spec) {
    throw new Error(
      `Unknown backfill table "${key}". Registered: ${BACKFILL_TABLES.map((t) => t.key).join(', ')}`,
    );
  }
  return spec;
}

/**
 * THE ONE BACKFILL LOOP. Selects the spec's needs-reembed set (scoped), and — only when
 * args.apply — re-embeds each row through the active embedder into the active column.
 *
 * A per-row failure is COUNTED and the sweep CONTINUES: one poison row must never stop the
 * other 3,500. A still-failing row stays NULL and therefore stays in the needs-reembed set;
 * with `args.backoff` (the worker) its retries are spaced out instead of repeating every sweep.
 */
export async function backfillTable(
  spec: BackfillTableSpec, projectFilter: string | null, args: BackfillArgs, pool: Pool = db
): Promise<BackfillStats> {
  const params: any[] = [];
  const whereSql = buildWhere(spec, args.force, projectFilter, params);
  const capped = args.maxRows !== undefined;
  // A capped run reads only cap + (rows currently in backoff) rows: backed-off rows are skipped for
  // free, so without the headroom a head-of-queue poison row could starve everything behind it.
  const limitSql = capped ? ` LIMIT ${Math.max(0, args.maxRows!) + (args.backoff?.snapshot().length ?? 0)}` : '';
  const rows = (await readReembedPage(
    pool, spec.table, spec.selectColumns, whereSql, spec.orderBy, limitSql, params
  )).rows;
  // The self-heal backlog count includes archived rows (see countReembedRows).
  const needing = capped
    ? await countReembedRows(pool, spec.table, whereSql, params)
    : rows.length;
  console.log(`📦 ${spec.label} needing re-embed (col=${COL}, force=${args.force}): ${needing}` +
    (capped ? ` (cap ${args.maxRows} this run)` : ''));
  let done = 0, failed = 0, deferred = 0, attempted = 0;
  for (const row of rows) {
    if (capped && attempted >= args.maxRows!) break;
    const text = spec.buildText(row);
    const key = `${spec.key}:${String(row.id)}`;
    if (args.backoff?.shouldDefer(key, text)) { deferred++; continue; }
    attempted++;
    try {
      if (args.apply) {
        const emb = await embeddingService.generateEmbedding({ text, role: 'document' });
        const vec = `[${emb.embedding.join(',')}]`;
        if (spec.hasHashColumns) {
          // STALENESS FACTS (W1.6): BOTH hashes become the hash of the text just
          // embedded, in the SAME statement as the vector — so a drained row (stale: its content_hash
          // was itself out of date; unknown: NULL/NULL) leaves the heal set. The WHERE re-checks the
          // inputs the text was built from: a concurrent edit makes it match 0 rows, so the row keeps
          // the edit's own hashes and stays in the set for the next sweep rather than being stamped
          // with a hash of text that is no longer its content.
          const h = hashEmbedText(text);
          const r = await updateVectorWithHashes(
            pool, spec.table, COL, vec, row.id, h, row.content, row.context_type, row.tags);
          if (r.rowCount === 0) { deferred++; attempted--; continue; }
        } else {
          await updateVector(pool, spec.table, COL, vec, row.id);
        }
        args.backoff?.recordSuccess(key);
      }
      done++;
      if (done % args.batchSize === 0) console.log(`   …${spec.label} ${done}/${rows.length}`);
    } catch (e) {
      failed++;
      console.error(`   ⚠️  ${spec.label} row ${String(row.id).slice(0, 8)} failed: ${(e as Error).message}`);
      // Only an input-determined failure backs the row off; a transport/outage failure neither
      // counts nor resets an existing entry, so the row is retried as soon as the embedder is back.
      if (args.apply && isDeterministicEmbedFailure(e)) args.backoff?.recordFailure(key, text, (e as Error).message);
    }
  }
  let staleUnknownRemaining = 0;
  if (spec.hasHashColumns && args.apply) {
    // The stale+unknown gauge counts archived rows too (see countStaleUnknown).
    staleUnknownRemaining = await countStaleUnknown(pool, spec.table);
  }
  return { total: rows.length, done, failed, deferred, needing, staleUnknownRemaining };
}

/** Backfill EVERY registered table, in registry order. Returns stats keyed by spec key. */
export async function backfillAllTables(
  projectFilter: string | null, args: BackfillArgs, pool: Pool = db
): Promise<Record<string, BackfillStats>> {
  const out: Record<string, BackfillStats> = {};
  let budget = args.maxRows; // ONE cap shared across tables, spent in registry order
  for (const spec of BACKFILL_TABLES) {
    out[spec.key] = await backfillTable(spec, projectFilter, { ...args, maxRows: budget }, pool);
    if (budget !== undefined) budget = Math.max(0, budget - out[spec.key].done - out[spec.key].failed);
  }
  return out;
}

/**
 * NAMED WRAPPERS — kept because existing tests and call sites import them by name. Thin
 * delegations to the registry; they hold no logic of their own, so they cannot drift from it.
 */
export async function backfillContexts(
  projectFilter: string | null, args: BackfillArgs, pool: Pool = db
): Promise<BackfillStats> {
  return backfillTable(backfillSpec('contexts'), projectFilter, args, pool);
}

export async function backfillDecisions(
  projectFilter: string | null, args: BackfillArgs, pool: Pool = db
): Promise<BackfillStats> {
  return backfillTable(backfillSpec('decisions'), projectFilter, args, pool);
}

export async function backfillTasks(
  projectFilter: string | null, args: BackfillArgs, pool: Pool = db
): Promise<BackfillStats> {
  return backfillTable(backfillSpec('tasks'), projectFilter, args, pool);
}

/** Resolve a project by UUID or name → id, or null if not found. */
export async function resolveProjectId(project: string, pool: Pool = db): Promise<string | null> {
  const byId = await findProjectIdById(pool, project);
  if (byId.rows.length) return byId.rows[0].id;
  const byName = await findProjectIdByName(pool, project);
  return byName.rows.length ? byName.rows[0].id : null;
}
