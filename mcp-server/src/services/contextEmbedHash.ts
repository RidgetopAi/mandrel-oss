/**
 * CONTEXT EMBEDDING-STALENESS FACTS (mandrel-refactor W1.1 remainder).
 *
 * `contexts.content_hash` = sha256 of the EXACT text the embedder is given for the row's current
 * content (buildContextEmbeddingText — type + tags + title + content[0:1000]), and
 * `contexts.embedded_hash` = the content_hash the stored vector was computed from. A row's
 * embedding is STALE exactly when `content_hash IS DISTINCT FROM embedded_hash`; both NULL
 * (every pre-migration-122 row) means "unknown", not stale — the W1.6 sweep owns backfilling it.
 *
 * ONE definition of each rule lives here so the writer (handlers/context.ts), the backfill loop
 * (services/reembedBackfill.ts) and the W1.6 sweep cannot drift apart.
 */
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { db } from '../config/database.js';
import {
  CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE,
  CONTEXT_STALE_SQL_PREDICATE,
  readContextEmbeddingStale,
} from '../repos/contextEmbedHashRepo.js';

/** Digest + encoding are named, not buried in call sites. */
export const EMBED_HASH_ALGORITHM = 'sha256';
export const EMBED_HASH_ENCODING = 'hex';

/** Hash the exact embed text (never the raw content — they differ: the builder adds type/tags/title). */
export function hashEmbedText(embedText: string): string {
  return createHash(EMBED_HASH_ALGORITHM).update(embedText, 'utf8').digest(EMBED_HASH_ENCODING);
}

/**
 * The two staleness SQL predicates are DEFINED in repos/contextEmbedHashRepo.ts (repos sit below
 * services, so the repo imports nothing from here) and re-exported unchanged.
 */
export { CONTEXT_STALE_SQL_PREDICATE, CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE };

/**
 * Is this context's stored embedding stale? `null` when no such row. Read helper for the W1.6
 * re-embed sweep; the decision is made in SQL (single source: CONTEXT_STALE_SQL_PREDICATE).
 */
export async function isEmbeddingStale(contextId: string, pool: Pick<Pool, 'query'> = db): Promise<boolean | null> {
  return readContextEmbeddingStale(pool, contextId);
}
