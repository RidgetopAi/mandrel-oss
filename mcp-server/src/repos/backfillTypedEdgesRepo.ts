/**
 * backfillTypedEdgesRepo — the ONLY SQL home of the typed-edge backfill's two scans: the
 * tagged-contexts read and the all-decisions read. Every function takes a REQUIRED Queryable
 * first (no default, so a caller cannot reach for the process pool by accident) and reads no
 * env. The SQL is moved VERBATIM from services/backfillTypedEdges.ts, and each function hands
 * back the raw QueryResult so the service's loops read `.rows` exactly as before; the
 * transaction, the minting and the dry-run rollback stay in the service.
 */
import type { QueryResult } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** A context carrying at least one tag. */
export interface TaggedContextRow {
  id: string;
  project_id: string | null;
  tags: string[] | null;
}

/** A decision with the columns the typed-edge backfill derives edges from. */
export interface BackfillDecisionRow {
  id: string;
  project_id: string | null;
  tags: string[] | null;
  metadata: any;
  superseded_by: string | null;
}

/** Contexts carrying threading tags, oldest first. */
export function readTaggedContexts(db: Queryable): Promise<QueryResult<TaggedContextRow>> {
  return db.query<TaggedContextRow>(
    `SELECT id, project_id, tags FROM contexts
       WHERE tags IS NOT NULL AND array_length(tags, 1) > 0
       ORDER BY created_at ASC`
  );
}

/** Every decision, oldest first. */
export function readAllDecisions(db: Queryable): Promise<QueryResult<BackfillDecisionRow>> {
  return db.query<BackfillDecisionRow>(
    `SELECT id, project_id, tags, metadata, superseded_by FROM technical_decisions
       ORDER BY decision_date ASC`
  );
}
