/**
 * THE LEXICAL RETRIEVAL CHANNEL (SEARCH P2b — BUILD 1).
 *
 * P2a (migration 091) put two tsvectors on each of contexts /
 * technical_decisions / tasks: `search_tsv` (prose, english-stemmed) and `search_idents`
 * (identifier tokens injected VERBATIM). This service is the retrieval half — it turns a
 * caller's query into ranked candidate lists from those columns.
 *
 * ⚠️ THE TWO MECHANICS P2a MEASURED AND THIS FILE MUST NOT UNDO. Both look like style and
 * both fail SILENTLY:
 *   * The identifier tsquery is built by CASTING A QUOTED LITERAL (`quote_literal(t)::tsquery`),
 *     never `to_tsquery()`/`plainto_tsquery()`. Those re-parse, and the parser treats `_` as
 *     blank, so `MANDREL_SEARCH_MIN_SIMILARITY` would be re-shredded into four common words
 *     and stop matching the document that contains it whole.
 *   * The PROSE tsquery is built from lexemes that came out of `to_tsvector` — i.e. ALREADY
 *     STEMMED — so it is assembled with `quote_literal` + `::tsquery` too. Handing a stemmed
 *     lexeme back to a `*_tsquery` function stems it AGAIN ('databas' → 'databa'), which
 *     matches nothing. That is the double-stemming trap from an earlier context, and it is the
 *     same trap in the retrieval path that services/absentTerms.ts closes in the probe path.
 *
 * ═══ VISIBILITY IS THE SEMANTIC PATH'S, EXACTLY ═══
 * Every row this service can return is filtered by `project_id = $1 AND archived_at IS NULL`,
 * which is what contextHandler.searchContext, decisionsHandler.searchDecisions and
 * tasksHandler.searchTasks each apply by default (soft delete) and what
 * smart_search inherits by never passing `includeArchived`. A channel that could surface a
 * row the other channel cannot is a LEAK, not a feature — so the scope columns are read from
 * the LEXICAL_TABLES registry that migration 091 and absent-term detection also read, rather
 * than written out here where they could drift from it.
 */

import { db } from '../config/database.js';
import { readLexicalCandidates, type LexicalKind } from '../repos/lexicalSearchRepo.js';
import { LEXICAL_SEARCH_CONFIG } from '../config/lexicalSearchConfig.js';
import { HYBRID_SEARCH_CONFIG } from '../config/hybridSearchConfig.js';
import { deriveTypedRecordHeadline } from '../config/recordHeadlineConfig.js';
import { extractIdentifiers } from '../utils/lexicalTokens.js';
import { logger } from '../utils/logger.js';

/** Which record kind a lexical row came from. Matches SmartSearchResult['type']. */
export type { LexicalKind };

export interface LexicalRow {
  readonly kind: LexicalKind;
  readonly id: string;
  readonly createdAt: Date | string | null;
  /** ts_rank over the PROSE vector. 0 when the row matched on identifiers only. */
  readonly proseRank: number;
  /** How many DISTINCT query identifier literals this row's `search_idents` contains. */
  readonly identHits: number;
  /** Did the prose vector match the query at all? */
  readonly proseHit: boolean;
  /** Display fields, per kind — enough to build a SmartSearchResult without a second fetch. */
  readonly title: string;
  readonly summary: string;
  readonly meta: Record<string, unknown>;
}

export interface LexicalSearchResult {
  /** Rows that matched ≥1 identifier literal, best first. May be empty. */
  readonly identRanked: readonly LexicalRow[];
  /** Rows that matched the prose vector, best first. May be empty. */
  readonly proseRanked: readonly LexicalRow[];
  /** The identifier literals extracted from the query (lowercased, de-duplicated). */
  readonly identifiers: readonly string[];
  /**
   * Set when the query exceeded HYBRID_SEARCH_CONFIG.lexicalQueryMaxChars and the lexical
   * channel was SKIPPED rather than run on a truncated query. See runLexicalSearch().
   */
  readonly skipped: { readonly reason: 'query_too_long'; readonly length: number; readonly cap: number } | null;
}

const NO_ROWS: readonly LexicalRow[] = Object.freeze([]);
const NO_IDENTIFIERS: readonly string[] = Object.freeze([]);

// The statement builder, LEXICAL_SEARCH_SQL, KIND_PROJECTIONS (the display registry) and the
// execution of the statement live in repos/lexicalSearchRepo.ts. The module-scope projection
// assertion (every LEXICAL_TABLES entry has a projection, every soft-delete column is the
// expected one) runs when that module is imported, which this file does at load.


/**
 * Retrieve lexical candidates for `query` in `projectId`.
 *
 * ═══ THE QUERY LENGTH BOUND, AND WHY IT SKIPS RATHER THAN TRUNCATES ═══
 * utils/lexicalTokens.extractIdentifiers() is quadratic in a contiguous run of word
 * characters (measured: 64 KB → 5.03 s of CPU; see HYBRID_SEARCH_CONFIG.lexicalQueryMaxChars).
 * Before P2b nothing put a caller-supplied string into it. Now every smart_search does.
 *
 * TRUNCATING was the obvious bound and it is the WRONG one here, for a reason that is about
 * correctness rather than cost. The absent-term veto (BUILD 4) returns EMPTY when a term is
 * absent from the corpus. Identifier extraction over a truncated query would miss a literal
 * that appears past the cut, that literal would then be checked as PROSE instead — where it
 * tokenises differently and reads as absent — and a query would be answered "we have no
 * record of X" about a record we do have. A bound whose failure mode is a confident wrong
 * empty is not a bound worth having.
 *
 * So an over-long query SKIPS the lexical layer entirely and falls back to exactly today's
 * semantic-only behaviour, with the reason reported. That is bounded CPU, no false absence,
 * no regression, and one branch a mutation probe can land on.
 */
export async function runLexicalSearch(
  projectId: string,
  query: string,
  perTableLimit: number = HYBRID_SEARCH_CONFIG.lexicalCandidatesPerTable,
): Promise<LexicalSearchResult> {
  const cap = HYBRID_SEARCH_CONFIG.lexicalQueryMaxChars;
  if (query.length > cap) {
    logger.warn(
      `⚠️ lexical channel SKIPPED: query is ${query.length} chars, cap ${cap} ` +
        `(MANDREL_SEARCH_LEXICAL_QUERY_MAX_CHARS). Semantic-only result.`,
    );
    return {
      identRanked: NO_ROWS,
      proseRanked: NO_ROWS,
      identifiers: NO_IDENTIFIERS,
      skipped: { reason: 'query_too_long', length: query.length, cap },
    };
  }

  const identifiers = extractIdentifiers(query);
  const rows = await readLexicalCandidates(
    db,
    projectId,
    LEXICAL_SEARCH_CONFIG.tsConfig,
    query,
    identifiers,
    perTableLimit,
  );

  const identRanked: LexicalRow[] = [];
  const proseRanked: LexicalRow[] = [];
  for (const r of rows) {
    const row: LexicalRow = {
      kind: r.kind as LexicalKind,
      id: r.id,
      createdAt: r.created_at ?? null,
      proseRank: Number(r.prose_rank) || 0,
      identHits: Number(r.ident_hits) || 0,
      proseHit: r.prose_hit === true,
      // A NULL title means this kind's headline is derived here, not in SQL (contexts).
      // `deriveTypedRecordHeadline` returns null for a body with no non-empty line, which
      // collapses to the same empty string the SQL path produced for an empty content.
      title:
        r.title ??
        deriveTypedRecordHeadline(
          ((r.meta ?? {}) as Record<string, unknown>).type as string | undefined,
          r.summary,
        ) ??
        '',
      summary: r.summary ?? '',
      meta: (r.meta ?? {}) as Record<string, unknown>,
    };
    if (r.channel === 'ident') identRanked.push(row);
    else proseRanked.push(row);
  }

  // The SQL emits one top-N per TABLE per channel; the channel's rank is GLOBAL across
  // tables, so the three per-table lists are merged here under the same ordering the SQL
  // used. Sorting in JS rather than in SQL keeps the per-table LIMITs (which is what bounds
  // the work) while still producing one ranked list per channel.
  identRanked.sort(
    (a, b) =>
      b.identHits - a.identHits ||
      b.proseRank - a.proseRank ||
      timeOf(b) - timeOf(a) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  proseRanked.sort(
    (a, b) =>
      b.proseRank - a.proseRank ||
      timeOf(b) - timeOf(a) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  return { identRanked, proseRanked, identifiers, skipped: null };
}

function timeOf(r: LexicalRow): number {
  if (!r.createdAt) return 0;
  const t = r.createdAt instanceof Date ? r.createdAt.getTime() : new Date(r.createdAt).getTime();
  return Number.isFinite(t) ? t : 0;
}
