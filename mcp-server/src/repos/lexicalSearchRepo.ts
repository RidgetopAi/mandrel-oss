/**
 * lexicalSearchRepo — SQL home of the lexical retrieval channel and the absent-term reads
 * (services/lexicalSearch.ts, services/absentTerms.ts). The statement builder, its
 * module-scope text (LEXICAL_SEARCH_SQL), the one execution of it, the whole-project
 * near-miss vocabulary read and the absence-clause builder live here; the services keep the
 * query-length bound, identifier extraction, row mapping, ranking and every caller decision.
 * Every function takes a REQUIRED Queryable first (no default, so a unit of work cannot reach
 * for the process pool by accident) and reads no environment of its own beyond the config
 * constants the statement text was already built from. SQL text, interpolated identifiers and
 * parameter order are moved verbatim from the services.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { LEXICAL_TABLES } from '../config/lexicalSearchConfig.js';
import { HYBRID_SEARCH_CONFIG } from '../config/hybridSearchConfig.js';

/** Which record kind a lexical row came from. Matches SmartSearchResult['type']. */
export type LexicalKind = 'context' | 'decision' | 'task';

/**
 * PER-KIND PROJECTION — the display columns each table contributes, and the timestamp that
 * feeds the deterministic tie-break.
 *
 * `timeColumn` is deliberately the SAME field the corresponding semantic adapter reports as
 * `createdAt` in handlers/smartSearch.ts (contexts.created_at, technical_decisions.decision_date,
 * tasks.created_at). The final tie-break is "score, then created_at, then id"; if the two
 * channels fed it different timestamps for the same record, one record could occupy two
 * positions in one total order.
 */
export interface KindProjection {
  readonly kind: LexicalKind;
  readonly table: string;
  readonly timeColumn: string;
  /**
   * SQL producing the row title, or `null` when the title is DERIVED IN TYPESCRIPT from
   * `summary` by `deriveTypedRecordHeadline` (config/recordHeadlineConfig.ts).
   *
   * Contexts have no title column, so their headline is a CLIP of the body — and a clip is
   * an ALGORITHM, not a literal. This projection used to render that algorithm in SQL
   * (a `left(x.content, …)` truncation), which made it the copy of the rule nothing in TypeScript
   * could read, let alone compare: it was the one most likely to drift silently, and it was
   * also the shortest of the five clips the codebase carried. Deleting the copy is a
   * stronger guarantee than reconciling it, and it costs nothing — `summaryExpr` already
   * selects the full `x.content` this row needs.
   */
  readonly titleExpr: string | null;
  /** SQL producing the row summary/body. */
  readonly summaryExpr: string;
  /** SQL producing a jsonb metadata blob. */
  readonly metaExpr: string;
}

export const KIND_PROJECTIONS: readonly KindProjection[] = Object.freeze([
  Object.freeze({
    kind: 'context' as const,
    table: 'contexts',
    timeColumn: 'created_at',
    titleExpr: null, // derived in TS — see KindProjection.titleExpr
    summaryExpr: `x.content`,
    metaExpr: `jsonb_build_object('tags', to_jsonb(x.tags), 'type', x.context_type, 'createdAt', x.created_at)`,
  }),
  Object.freeze({
    kind: 'decision' as const,
    table: 'technical_decisions',
    timeColumn: 'decision_date',
    titleExpr: `'DECISION: ' || x.title`,
    summaryExpr: `coalesce(x.description, '')`,
    metaExpr: `jsonb_build_object('decisionType', x.decision_type, 'impactLevel', x.impact_level, 'tags', to_jsonb(x.tags))`,
  }),
  Object.freeze({
    kind: 'task' as const,
    table: 'tasks',
    timeColumn: 'created_at',
    titleExpr: `'TASK: ' || x.title`,
    summaryExpr: `coalesce(x.description, x.title)`,
    metaExpr: `jsonb_build_object('taskType', x.type, 'status', x.status, 'priority', x.priority, 'tags', to_jsonb(x.tags))`,
  }),
]);

/**
 * THE REGISTRY IS THE POPULATION (C3 — name the population your guard enumerates).
 *
 * KIND_PROJECTIONS above says how to DISPLAY each table's rows; LEXICAL_TABLES (migration
 * 091's registry) says which tables have lexical columns and what their scope columns are.
 * Those two lists must name the same tables, and this function is where that is asserted at
 * module scope rather than discovered by a query returning nothing. A fourth lexical table
 * added to the registry without a projection here fails LOUDLY at first search, not silently
 * by contributing no candidates — which is the third-state failure this repo keeps paying for.
 */
function projectionFor(table: string): KindProjection {
  const p = KIND_PROJECTIONS.find((k) => k.table === table);
  if (!p) {
    throw new Error(
      `[lexicalSearch] table '${table}' is in LEXICAL_TABLES but has no display projection. ` +
        `Refusing to silently omit it from the lexical channel — a source that contributes no ` +
        `candidates is indistinguishable from a source where nothing matched.`,
    );
  }
  return p;
}

/**
 * Build the one statement.
 *
 * Params: $1 projectId · $2 tsConfig · $3 raw query · $4 identifier literals (text[]) ·
 *         $5 per-table candidate limit.
 *
 * SHAPE. One CTE derives the two tsqueries from the query text INSIDE the database — the
 * prose one from `to_tsvector`'s own lexemes (so the stemmer that indexed the documents is
 * the stemmer that reads them), the identifier one from the array the caller extracted. Then
 * one CTE per table produces every matching row with its two ranking facts, and two more
 * take the top-N of each ranking. The per-table LIMITs are what keep this bounded; the
 * fusion only needs enough depth for a row to HAVE a rank.
 *
 * WHY THE PROSE LEXEMES EXCLUDE THE IDENTIFIER LITERALS. The default parser also emits
 * `anchorgate.ts:122` as a prose lexeme, so without the exclusion the same string would be
 * searched under both channels and an identifier hit would be double-counted into the prose
 * rank it is supposed to be independent of. Same rule, same reason, as the de-duplication in
 * services/absentTerms.ts.
 */
/**
 * THE SOFT-DELETE COLUMN this channel filters on, written out in CODE rather than only
 * reached through `t.archivedColumn`.
 *
 * Two reasons, and the second is the one that matters. First, a reader (and
 * src/tests/archivedPredicateSweep.contract.test.ts, which cannot see through the
 * interpolation) can see the predicate exists at all. Second, it is ASSERTED against the
 * registry rather than substituted for it: LEXICAL_TABLES stays the single source of the
 * name, and a registry entry that ever declares a DIFFERENT soft-delete column fails loudly
 * here instead of quietly producing a scoping arm nobody reviewed. That is the failure this
 * whole file's visibility section exists to prevent — a channel that can surface a row the
 * semantic path cannot.
 */
const EXPECTED_SOFT_DELETE_COLUMN = 'archived_at';

function buildLexicalSearchSql(): string {
  const mode = HYBRID_SEARCH_CONFIG.proseMatchMode;
  // 'off' builds a prose tsquery of NULL, which every predicate below already handles as
  // "no prose match" — so the ablation runs the same statement rather than a second one.
  const joiner = mode === 'all' ? "' & '" : "' | '";
  // ⚠️ THE 'off' FORM STILL REFERENCES $2 AND $3, AND THAT IS NOT DECORATION. A bare
  // `NULL::tsquery` leaves those two parameters unreferenced by the statement, and Postgres
  // then cannot infer their types and REFUSES to prepare it — so the whole lexical query
  // throws, is caught as a degraded source, and the ablation silently measures "lexical
  // channel off" instead of "prose channel off". MEASURED: that is exactly what happened on
  // the first run of this ablation, and it reported a clean 4/17 that looked like a finding.
  const proseQuery = mode === 'off'
    ? '(SELECT NULL::tsquery WHERE $2::regconfig IS NOT NULL AND $3::text IS NOT NULL)'
    : `(SELECT string_agg(quote_literal(l), ${joiner})
         FROM unnest(tsvector_to_array(to_tsvector($2::regconfig, $3::text))) AS l
        WHERE l <> ALL($4::text[]))::tsquery`;

  const parts: string[] = [];
  const tails: string[] = [];
  for (const t of LEXICAL_TABLES) {
    const p = projectionFor(t.table);
    if (t.archivedColumn !== EXPECTED_SOFT_DELETE_COLUMN) {
      throw new Error(
        `[lexicalSearch] table '${t.table}' declares soft-delete column ` +
          `'${t.archivedColumn}', not '${EXPECTED_SOFT_DELETE_COLUMN}'. Refusing to build the ` +
          `lexical query until this file states how that table is scoped — an unreviewed ` +
          `visibility arm is a leak, not a feature.`,
      );
    }
    const base = `lx_${p.kind}`;
    // SOFT-DELETE-VIA: EXPECTED_SOFT_DELETE_COLUMN — every arm emitted below carries
    // `AND x.<archived column> IS NULL`, but both the table and the column arrive through
    // interpolation, so the archived-predicate sweep cannot read the FROM target and correctly
    // refuses to guess. The column is pinned in CODE by the constant of that name (and the
    // loop above REFUSES to build the query for a registry entry that declares a different
    // one), the clause is asserted per registry entry in hybridSearch.contract.test.ts, and
    // the same file probes an archived row behaviourally by a marker only it contains.
    parts.push(`
    ${base} AS (
      SELECT '${p.kind}'::text AS kind,
             x.id::text        AS id,
             x.${p.timeColumn} AS created_at,
             CASE WHEN q.pq IS NULL THEN 0::float4
                  ELSE ts_rank(x.${t.tsvColumn}, q.pq) END           AS prose_rank,
             (SELECT count(*) FROM unnest($4::text[]) AS lit
               WHERE x.${t.identsColumn} @@ quote_literal(lit)::tsquery) AS ident_hits,
             (q.pq IS NOT NULL AND x.${t.tsvColumn} @@ q.pq)         AS prose_hit,
             ${p.titleExpr ?? 'NULL::text'}   AS title,
             ${p.summaryExpr} AS summary,
             ${p.metaExpr}    AS meta
        FROM ${p.table} x CROSS JOIN q
       WHERE x.${t.projectColumn} = $1
         AND x.${t.archivedColumn} IS NULL
         AND ( (q.pq IS NOT NULL AND x.${t.tsvColumn} @@ q.pq)
            OR (q.iq IS NOT NULL AND x.${t.identsColumn} @@ q.iq) )
    ),
    ${base}_i AS (
      SELECT *, 'ident'::text AS channel FROM ${base} WHERE ident_hits > 0
       ORDER BY ident_hits DESC, prose_rank DESC, created_at DESC NULLS LAST, id ASC LIMIT $5
    ),
    ${base}_p AS (
      SELECT *, 'prose'::text AS channel FROM ${base} WHERE prose_hit
       ORDER BY prose_rank DESC, created_at DESC NULLS LAST, id ASC LIMIT $5
    )`);
    tails.push(`SELECT * FROM ${base}_i`, `SELECT * FROM ${base}_p`);
  }

  return `
  WITH q AS (
    SELECT
      ${proseQuery} AS pq,
      (SELECT string_agg(quote_literal(l), ' | ')
         FROM unnest($4::text[]) AS l)::tsquery AS iq
  ),
  ${parts.join(',\n')}
  ${tails.join('\n  UNION ALL\n  ')}
  `;
}

/** Exposed so a guard can assert the statement's shape without re-deriving it. */
export const LEXICAL_SEARCH_SQL = buildLexicalSearchSql();

/**
 * Run the one lexical statement. Params: $1 projectId · $2 tsConfig · $3 raw query ·
 * $4 identifier literals (text[]) · $5 per-table candidate limit — passed through in the
 * order the service always bound them.
 */
export async function readLexicalCandidates(
  db: Queryable,
  projectId: string,
  tsConfig: string,
  query: string,
  identifiers: readonly string[],
  perTableLimit: number,
): Promise<any[]> {
  const res = await db.query(LEXICAL_SEARCH_SQL, [
    projectId,
    tsConfig,
    query,
    identifiers,
    perTableLimit,
  ]);
  return res.rows;
}


/**
 * One near-miss vocabulary read per LEXICAL_TABLES entry, CONCURRENT; Promise.all rejects if
 * ANY table fails, so a partial vocabulary is never returned. Returns the rows of each table's
 * read, in registry order.
 */
export async function readNearMissWords(
  db: Queryable,
  projectId: string,
  minLen: number,
  maxLen: number,
): Promise<Array<{ rows: any[] }>> {
  return Promise.all(LEXICAL_TABLES.map((t) => db.query(
    `SELECT DISTINCT w AS word
       FROM (SELECT unnest(tsvector_to_array(x.${t.tsvColumn})) AS w
               FROM ${t.table} x
              WHERE x.${t.projectColumn} = $1 AND x.${t.archivedColumn} IS NULL) v
      WHERE length(w) BETWEEN $2 AND $3`,
    [projectId, minLen, maxLen],
  )));
}

/**
 * Build the "this term appears nowhere" predicate: one NOT EXISTS per table PER KIND.
 *
 * Two arms per table rather than one `CASE WHEN kind = ...` arm, deliberately: a CASE over
 * two different columns is opaque to the planner and gives up the GIN index on both, which
 * turns a term check into a sequential scan of the whole project. The kind literal inside
 * each arm lets the planner discard the irrelevant one per row.
 *
 * Enumerated from LEXICAL_TABLES so the population is the registry, not whatever tables the
 * author of this function happened to remember (C3 — name the population). Adding a fourth
 * lexical table means editing the registry and a migration; this function needs no change.
 */
export function buildAbsenceClauses(projectParam: string): string {
  const arms: string[] = [];
  for (const t of LEXICAL_TABLES) {
    const scope = `x.${t.projectColumn} = ${projectParam} AND x.${t.archivedColumn} IS NULL`;
    arms.push(
      `NOT EXISTS (SELECT 1 FROM ${t.table} x WHERE ${scope}` +
        ` AND term.kind = 'prose' AND x.${t.tsvColumn} @@ quote_literal(term.lexeme)::tsquery)`,
    );
    arms.push(
      `NOT EXISTS (SELECT 1 FROM ${t.table} x WHERE ${scope}` +
        ` AND term.kind = 'identifier' AND x.${t.identsColumn} @@ quote_literal(term.lexeme)::tsquery)`,
    );
  }
  return arms.join('\n         AND ');
}
