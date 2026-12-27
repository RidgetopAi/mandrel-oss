/**
 * archiveDisclosureRepo — the ONLY SQL home of the archive-disclosure count and the tag
 * census. Both read the record tables named by the frozen DISCLOSABLE_TABLES registry
 * (config/archiveDisclosureConfig.ts), so the table and column names arrive as parameters
 * taken from that registry, never from caller input. Every function takes a REQUIRED
 * Queryable first (no default, so a caller cannot reach for the process pool by accident)
 * and reads no env. The SQL text, its interpolated identifiers and its parameter order are
 * moved VERBATIM from services/archiveDisclosure.ts and services/tagCensus.ts; the
 * fail-loud catch, the tri-state and the row mapping stay in the services.
 */
import type { QueryResult } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The registry columns one disclosable table is read through. */
export interface DisclosableTableSpec {
  table: string;
  projectColumn: string;
  archivedColumn: string;
  tagsColumn: string;
  entity: string;
}

/**
 * Count of archived rows across ALL projects for one table.
 * SOFT-DELETE-EXEMPT: this query's ENTIRE PURPOSE is to count the archived rows —
 * `archived_at IS NOT NULL` is the inverse of the usual predicate, deliberately.
 */
export function countArchivedAllProjects(
  db: Queryable,
  t: Pick<DisclosableTableSpec, 'table' | 'archivedColumn'>,
): Promise<QueryResult> {
  return db.query(
    `SELECT count(*)::int AS n FROM ${t.table} r WHERE r.${t.archivedColumn} IS NOT NULL`,
    [],
  );
}

/**
 * Count of archived rows in one project (by id OR name) for one table.
 * SOFT-DELETE-EXEMPT: see countArchivedAllProjects.
 */
export function countArchivedForProject(
  db: Queryable,
  t: Pick<DisclosableTableSpec, 'table' | 'projectColumn' | 'archivedColumn'>,
  projectId: string,
): Promise<QueryResult> {
  return db.query(
    `SELECT count(*)::int AS n
             FROM ${t.table} r
             JOIN projects p ON p.id = r.${t.projectColumn}
            WHERE (p.id::text = $1 OR p.name = $1)
              AND r.${t.archivedColumn} IS NOT NULL`,
    [projectId],
  );
}

/**
 * The tag census: one UNION ALL over the tables in scope, unnesting the tags array.
 * SOFT-DELETE-VIA: `branches` — each UNION branch carries `archived_at IS NULL` unless
 * includeArchived is set.
 */
export function readTagCensus(
  db: Queryable,
  tables: readonly Pick<DisclosableTableSpec, 'table' | 'entity' | 'projectColumn' | 'archivedColumn' | 'tagsColumn'>[],
  includeArchived: boolean,
  projectId: string,
  prefix: string | null,
): Promise<QueryResult> {
  // $1 = projectId, $2 = prefix-or-null. The prefix is matched with a parameterised
  // `LIKE` on an ESCAPED literal — a caller-supplied `%` or `_` is data, not syntax.
  const params: any[] = [projectId, prefix];
  const branches = tables.map((t) => {
    const archived = includeArchived ? '' : ` AND ${t.archivedColumn} IS NULL`;
    return `SELECT '${t.entity}'::text AS entity, unnest(${t.tagsColumn}) AS tag
              FROM ${t.table}
             WHERE ${t.projectColumn} = $1${archived}
               AND ${t.tagsColumn} IS NOT NULL`;
  });

  const sql = `
    WITH exploded AS (
      ${branches.join('\n      UNION ALL\n      ')}
    ), filtered AS (
      SELECT entity, tag FROM exploded
       WHERE $2::text IS NULL
          OR tag LIKE replace(replace(replace($2::text, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'
    )
    SELECT tag,
           -- SUM of the per-entity counts, NOT count(*): count(*) over this grouped
           -- subquery would count (tag, entity) GROUPS — at most 3 — and every tag would
           -- report a count of 1..3 while looking entirely plausible.
           sum(per_entity)::int AS total,
           jsonb_object_agg(entity, per_entity) AS by_entity
      FROM (
        SELECT tag, entity, count(*)::int AS per_entity FROM filtered GROUP BY tag, entity
      ) g
     GROUP BY tag
     ORDER BY sum(per_entity) DESC, tag ASC`;

  return db.query(sql, params);
}
