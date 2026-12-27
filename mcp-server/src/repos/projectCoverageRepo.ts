/**
 * projectCoverageRepo — the ONLY SQL home of the project-coverage reads (W3.3). Every function
 * takes a REQUIRED Queryable first (no default) and reads no env. Moved verbatim out of
 * services/projectCoverage.ts: same SQL text, same parameters. The caller passes the table and
 * recency-column NAMES (chosen from its closed RECORD_SOURCES list); this module never
 * interpolates anything else.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** One listed record row: id, the table's recency value, attribution. */
export interface ProjectRecordRow {
  id: string;
  recency: Date | null;
  session_id: string | null;
}

/** The provenance classes the link_provenance view emits. */
export type ProvenanceClass = 'declared' | 'guessed';

/** One edge row from the link_provenance view. */
export interface CoverageEdgeRow {
  from_id: string;
  to_id: string;
  edge_type: string;
  provenance_class: ProvenanceClass;
}

/** Every record of one kind in the project (ids, recency, attribution only). */
export async function listProjectRecordRows(
  q: Queryable,
  table: string,
  recencyColumn: string,
  projectId: string,
): Promise<ProjectRecordRow[]> {
  const { rows } = await q.query(
    `SELECT id::text AS id, ${recencyColumn} AS recency, session_id::text AS session_id
         FROM ${table}
        WHERE project_id = $1`,
    [projectId],
  );
  return rows;
}

/** Every typed edge touching any of the ids, through the link_provenance view. */
export async function readCoverageEdgeRows(q: Queryable, ids: string[]): Promise<CoverageEdgeRow[]> {
  const { rows } = await q.query(
    `SELECT from_id::text AS from_id, to_id::text AS to_id, edge_type, provenance_class
       FROM link_provenance
      WHERE from_id = ANY($1::uuid[]) OR to_id = ANY($1::uuid[])`,
    [ids],
  );
  return rows;
}
