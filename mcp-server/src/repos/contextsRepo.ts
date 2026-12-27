/**
 * contextsRepo — the sanctioned SQL home for the `contexts` table (W3.2 punch 12).
 *
 * `insertContext` is the context INSERT moved VERBATIM out of handlers/context.ts
 * (storeContext): same statement text, same 14 parameters in the same order, the vector
 * column still interpolated from activeEmbeddingColumn(), mapped_at still
 * CURRENT_TIMESTAMP, 'umap' still the mapping method. The parameter ORDER lives only here;
 * callers pass a named `InsertContextValues` object.
 *
 * `q` is REQUIRED (no default) and typed structurally — any object with pg's `query`
 * method (a Pool, a PoolClient, the db wrapper). This module reads no env.
 */

import type { QueryResult, QueryResultRow } from 'pg';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';

/**
 * The structural slice of pg this repo needs: the text form of `query`. A Pool, a PoolClient, the
 * db wrapper and the unit-of-work handle all satisfy it.
 */
export interface InsertContextQueryable {
  query<R extends QueryResultRow = any>(text: string, values?: any[]): Promise<QueryResult<R>>;
}

/** The mapping method stamped on every inserted row. */
const MAPPING_METHOD = 'umap';

export interface InsertContextValues {
  projectId: string;
  sessionId: string | null;
  contextType: string;
  /** Already trimmed by the caller. */
  content: string;
  /** pgvector text form (`[a,b,c]`), or null when the embedder failed (degraded persist). */
  embeddingVector: string | null;
  relevanceScore: number;
  tags: string[];
  /** JSON text of the metadata object. */
  metadataJson: string;
  vectorX: number;
  vectorY: number;
  vectorZ: number;
  /** Content hash — always written. */
  contentHash: string;
  /** Hash of the content that was embedded; null when no vector was written in this INSERT. */
  embeddedHash: string | null;
}

export interface InsertedContextRow {
  id: string;
  created_at: Date;
  content: string;
  tags: string[];
}

export async function insertContext(
  q: InsertContextQueryable,
  values: InsertContextValues
): Promise<{ rows: InsertedContextRow[] }> {
  const sqlQuery = `
        INSERT INTO contexts (
          project_id, session_id, context_type, content,
          ${activeEmbeddingColumn()}, relevance_score, tags, metadata,
          vector_x, vector_y, vector_z, mapping_method, mapped_at,
          content_hash, embedded_hash
        ) VALUES ($1, $2, $3, $4, $5::vector, $6, $7, $8, $9, $10, $11, $12, CURRENT_TIMESTAMP, $13, $14)
        RETURNING id, created_at, content, tags
      `;

  const sqlParams = [
    values.projectId,
    values.sessionId,
    values.contextType,
    values.content,
    values.embeddingVector,
    values.relevanceScore,
    values.tags,
    values.metadataJson,
    values.vectorX,
    values.vectorY,
    values.vectorZ,
    MAPPING_METHOD,
    values.contentHash,
    values.embeddedHash,
  ];

  return q.query(sqlQuery, sqlParams) as Promise<{ rows: InsertedContextRow[] }>;
}

/** archiveContext's UPDATE, moved verbatim: flips a LIVE row of this project to archived. */
export async function archiveContextRow(
  q: InsertContextQueryable,
  contextId: string,
  projectId: string,
): Promise<{ id: string; archived_at: string | Date } | undefined> {
  const updated = await q.query(
    `UPDATE contexts SET archived_at = now()
       WHERE id = $1 AND project_id = $2 AND archived_at IS NULL
       RETURNING id::text AS id, archived_at`,
    [contextId, projectId]
  );
  return updated.rows[0];
}

/**
 * The bulk archive's UPDATE: flips every LIVE row of this project among `contextIds`, in one
 * statement, and returns the ids it flipped. The project predicate is part of the WHERE — an id of
 * another project, an already-archived id and an unknown id match nothing and are simply absent
 * from the answer.
 */
export async function archiveContextRows(
  q: InsertContextQueryable,
  contextIds: string[],
  projectId: string,
): Promise<string[]> {
  const updated = await q.query(
    `UPDATE contexts SET archived_at = now()
       WHERE id = ANY($1::uuid[]) AND project_id = $2 AND archived_at IS NULL
       RETURNING id::text AS id`,
    [contextIds, projectId]
  );
  return updated.rows.map((r: { id: string }) => r.id);
}

/** archiveContext's probe, moved verbatim: the row's id and archived_at, archived or not. */
export async function probeContextArchived(
  q: InsertContextQueryable,
  contextId: string,
  projectId: string,
): Promise<{ id: string; archived_at: string | Date | null } | undefined> {
  const probe = await q.query(
    `SELECT id::text AS id, archived_at FROM contexts WHERE id = $1 AND project_id = $2`,
    [contextId, projectId]
  );
  return probe.rows[0];
}

/** restoreContext's UPDATE, moved verbatim: clears archived_at on an ARCHIVED row of this project. */
export async function restoreContextRow(
  q: InsertContextQueryable,
  contextId: string,
  projectId: string,
): Promise<{ id: string } | undefined> {
  const updated = await q.query(
    `UPDATE contexts SET archived_at = NULL
       WHERE id = $1 AND project_id = $2 AND archived_at IS NOT NULL
       RETURNING id::text AS id`,
    [contextId, projectId]
  );
  return updated.rows[0];
}
