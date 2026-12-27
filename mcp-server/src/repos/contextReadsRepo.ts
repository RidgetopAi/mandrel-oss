/**
 * contextReadsRepo — the sanctioned SQL home for the remaining core-table statements of
 * handlers/context.ts and routes/context.routes.ts (mandrel-refactor W3.3), beside
 * contextsRepo.ts (the INSERT + archive/restore statements).
 *
 * Every statement here is moved VERBATIM: same SQL text, same interpolated identifiers
 * (activeEmbeddingColumn() and the caller-built archived / WHERE fragments), same parameter
 * order. Each function takes a REQUIRED `q` first (any object with pg's `query` — a Pool, a
 * PoolClient, the db wrapper); the caller passes the same value it used for that statement
 * before the move. This module reads no env beyond the embedding-column helper the moved
 * statements already called.
 *
 * The fragments the callers still build (`archivedFilter`, `whereSql`, the SET list, the
 * score expressions) are SQL the CALLER owns and binds the parameters for; they never carry a
 * user value, only `$n` placeholders.
 */

import type { QueryResult, QueryResultRow } from 'pg';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';

export interface ContextReadsQueryable {
  query<R extends QueryResultRow = any>(text: string, values?: any[]): Promise<QueryResult<R>>;
}

type Q = ContextReadsQueryable;

/** storeContext's reference-vector read for context-aware 3D mapping (newest 100 embedded rows). */
export function readRecentEmbeddedVectors(q: Q, projectId: string) {
  return q.query(
    `SELECT ${activeEmbeddingColumn()} AS embedding, vector_x, vector_y, vector_z
             FROM contexts
             WHERE project_id = $1 AND vector_x IS NOT NULL AND ${activeEmbeddingColumn()} IS NOT NULL
             ORDER BY created_at DESC
             LIMIT 100`,
    [projectId]
  );
}

/** isHierarchicalEnabled's per-project flag read. */
export function readHierarchicalFlag(q: Q, projectId: string) {
  return q.query(
    `SELECT metadata->>'hierarchical_memory_enabled' as enabled FROM projects WHERE id = $1`,
    [projectId]
  );
}

/** The score expressions the three context_search SELECT heads interpolate (built by the caller). */
export interface SearchHeadParts {
  simExpr: string;
  recExpr: string;
  impExpr: string;
  typeWeightCase: string;
  /** The (id-boosted) combined_score expression; hierarchical branches only. */
  combinedExpr: string;
  /** The (id-boosted) similarity expression; baseline branch only. */
  baselineSimExpr: string;
  /** The retrieval gate (id/tag relaxation). */
  gateClause: string;
}

/** Recency-focused hierarchical branch: SELECT head + FROM/WHERE gate + 60-day temporal filter. */
export function recencySearchHead(p: SearchHeadParts): string {
  return `
          SELECT
            id, project_id, session_id, context_type, content,
            created_at, relevance_score, tags, metadata,
            ${p.simExpr} as similarity,
            ${p.recExpr} as recency_score,
            ${p.impExpr} as importance_score,
            ${p.typeWeightCase} as type_weight,
            ${p.combinedExpr} as combined_score
          FROM contexts
          WHERE ${p.gateClause}
            AND created_at > NOW() - INTERVAL '60 days'
        `;
}

/** Balanced hierarchical branch: SELECT head + FROM/WHERE gate. */
export function balancedSearchHead(p: SearchHeadParts): string {
  return `
          SELECT
            id, project_id, session_id, context_type, content,
            created_at, relevance_score, tags, metadata,
            ${p.simExpr} as similarity,
            ${p.recExpr} as recency_score,
            ${p.impExpr} as importance_score,
            ${p.typeWeightCase} as type_weight,
            ${p.combinedExpr} as combined_score
          FROM contexts
          WHERE ${p.gateClause}
        `;
}

/** Baseline branch: vector similarity only. */
export function baselineSearchHead(p: SearchHeadParts): string {
  return `
          SELECT
            id, project_id, session_id, context_type, content,
            created_at, relevance_score, tags, metadata,
            ${p.baselineSimExpr} as similarity
          FROM contexts
          WHERE ${p.gateClause}
        `;
}

/** countContext's COUNT over the shared gate + filter (no LIMIT). */
// SOFT-DELETE-VIA: filterClause — the archived predicate arrives INSIDE filterClause, built by the one shared filter builder in handlers/context.ts; the count and the page share it.
export function countContextsByFilter(q: Q, gateClause: string, filterClause: string, params: any[]) {
  return q.query(
    `SELECT COUNT(*)::int AS count FROM contexts WHERE ${gateClause}${filterClause}`,
    params
  );
}

/** ensureSessionId's existence probe (explicit id and active-session verification). */
export function readSessionIdExists(q: Q, sessionId: string) {
  return q.query('SELECT id FROM sessions WHERE id = $1', [sessionId]);
}

/** getRecentContext's newest-first page for one project. */
export function readRecentContexts(q: Q, projectId: string, archivedFilter: string, limit: number) {
  return q.query(
    `
        SELECT
          id, project_id, session_id, context_type, content,
          created_at, relevance_score, tags, metadata
        FROM contexts
        WHERE project_id = $1${archivedFilter}
        ORDER BY created_at DESC
        LIMIT $2
      `,
    [projectId, limit]
  );
}

/** getContextStats: total count. */
export function readStatsTotal(q: Q, projectId: string, archivedFilter: string) {
  return q.query(`SELECT COUNT(*) as count FROM contexts WHERE project_id = $1${archivedFilter}`, [projectId]);
}

/** getContextStats: count by type. */
export function readStatsByType(q: Q, projectId: string, archivedFilter: string) {
  return q.query(`
        SELECT context_type, COUNT(*) as count
        FROM contexts
        WHERE project_id = $1${archivedFilter}
        GROUP BY context_type
        ORDER BY count DESC
      `, [projectId]);
}

/** getContextStats: last-24-hours count. */
export function readStatsRecent(q: Q, projectId: string, archivedFilter: string) {
  return q.query(`
        SELECT COUNT(*) as count
        FROM contexts
        WHERE project_id = $1 AND created_at > NOW() - INTERVAL '24 hours'${archivedFilter}
      `, [projectId]);
}

/** getContextStats: embedded count under the ACTIVE embedder's column. */
export function readStatsEmbedded(q: Q, projectId: string, archivedFilter: string) {
  return q.query(`
        SELECT COUNT(*) as count
        FROM contexts
        WHERE project_id = $1 AND ${activeEmbeddingColumn()} IS NOT NULL${archivedFilter}
      `, [projectId]);
}

/** getContextById: one row, project-scoped, archived rows included. */
export function readContextByIdInProject(q: Q, contextId: string, projectId: string) {
  return q.query(
    `SELECT id, project_id, session_id, context_type, content, created_at, relevance_score,
              tags, metadata, archived_at
         FROM contexts WHERE id = $1 AND project_id = $2`,
    [contextId, projectId]
  );
}

/** updateContext's UPDATE: the caller builds the SET list and the id/project placeholders. */
export function updateContextRow(q: Q, setClause: string, idIdx: number, projIdx: number, params: any[]) {
  return q.query(
    `
      UPDATE contexts
      SET ${setClause}
      WHERE id = $${idIdx} AND project_id = $${projIdx}
      RETURNING id::text AS id, project_id, session_id, context_type, content,
                created_at, relevance_score, tags, metadata
    `,
    params
  );
}

/** updateContext's re-embed step 1: stamp content_hash before the embedder runs. */
export function stampContentHash(q: Q, contentHash: string, contextId: string) {
  return q.query('UPDATE contexts SET content_hash = $1 WHERE id = $2', [contentHash, contextId]);
}

/** updateContext's re-embed step 2: write the new vector and its embedded_hash. */
export function writeReembedding(q: Q, vectorText: string, contextId: string, embedHash: string) {
  return q.query(
    `UPDATE contexts SET ${activeEmbeddingColumn()} = $1::vector, embedded_hash = $3 WHERE id = $2`,
    [vectorText, contextId, embedHash]
  );
}

/** context_search by id: the bare row read (route). */
export function readContextById(q: Q, contextId: string) {
  return q.query(
    `SELECT id, project_id, session_id, context_type, content,
                  created_at, relevance_score, tags, metadata
           FROM contexts WHERE id = $1`,
    [contextId]
  );
}

/** context_search tags-only page: the shared WHERE + ordering/limit/offset tail the route built. */
export function readTagsOnlyPage(q: Q, whereSql: string, tail: string, params: any[]) {
  return q.query(
    `SELECT id, project_id, session_id, context_type, content,
                          created_at, relevance_score, tags, metadata
                   FROM contexts
                   ${whereSql}${tail}`,
    params
  );
}

/** context_search tags-only total: COUNT over the SAME WHERE (no LIMIT). */
// SOFT-DELETE-VIA: whereSql — the archived predicate arrives INSIDE whereSql, appended by the route when includeArchived is falsy; the page and this count share it.
export function countTagsOnlyTotal(q: Q, whereSql: string, params: any[]) {
  return q.query(`SELECT COUNT(*)::int AS count FROM contexts ${whereSql}`, params);
}
