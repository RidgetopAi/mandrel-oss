/**
 * contextMetadataFilters — SQL predicate text for the metadata-backed browse filters
 * (`source`, `unread`) on the contexts list.
 *
 * Builds predicate text and bind values ONLY; it never touches the database. The caller
 * (ContextService.searchContexts) owns the query, so parameter ordering stays in one
 * place and this module needs no pool. Browse mode only: free-text search goes to the
 * canonical engine and never reaches here.
 *
 * - `source`: exact match on `metadata->>'source'`.
 * - `unread`: when true, rows whose `metadata->>'readAt'` is absent or JSON null. A false
 *   or absent flag adds no predicate (read and unread both listed).
 */

export interface ContextMetadataFilters {
  source?: string;
  unread?: boolean;
}

/**
 * Returns the ` AND …` text for the requested filters and pushes each bind value onto
 * `sqlParams` (placeholder numbers follow `sqlParams.length` at push time).
 */
export function contextMetadataPredicate(
  filters: ContextMetadataFilters,
  sqlParams: unknown[]
): string {
  let sql = '';
  if (filters.source) {
    sqlParams.push(filters.source);
    sql += ` AND c.metadata->>'source' = $${sqlParams.length}`;
  }
  if (filters.unread) {
    sql += ` AND (c.metadata->>'readAt') IS NULL`;
  }
  return sql;
}
