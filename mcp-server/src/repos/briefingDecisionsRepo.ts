/**
 * briefingDecisionsRepo — the two technical_decisions reads behind the project briefing:
 * the LIVE decisions (the body is current guidance) and the DEAD-END decisions (every
 * rejected-record signal).
 *
 * THE SUPERSESSION RULE (the same one services/trust.ts applies): a `supersedes` edge into
 * a decision counts as a declared supersession UNLESS its created_by is
 * BELIEF_EDGE_CREATED_BY — the belief adjudicator's soft signal. The links table only
 * admits declared provenance for edge_type 'supersedes', so no provenance filter is needed
 * beyond that. A decision demoted only by such an edge (no pointer, status still 'active')
 * therefore leaves the live read and enters the dead-end read.
 *
 * Every function takes a REQUIRED Queryable first, so a caller cannot reach this file's SQL
 * on an ambient pool by omission; nothing here reads the environment.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { BELIEF_EDGE_CREATED_BY } from '../config/beliefConfig.js';

/** The declared `supersedes` edge into `d` (alias `d` is the technical_decisions row). */
const DECLARED_SUPERSEDES_EDGE_INTO_D = `
  FROM links l
 WHERE l.to_id = d.id AND l.edge_type = 'supersedes'
   AND l.created_by IS DISTINCT FROM $3`;

/** The live-decision row the briefing renders. */
export interface LiveBriefingDecisionRow {
  id: string;
  title: string;
  rationale: string;
  decision_type: string;
  superseded_by: string | null;
  outcome_status: string | null;
  tags: string[] | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
}

/** The dead-end-decision row the briefing renders. */
export interface DeadEndDecisionRow {
  id: string;
  title: string;
  superseded_by: string | null;
  /** The newest declared supersedes edge's from_id, or null when no such edge exists. */
  superseded_by_edge: string | null;
  superseded_reason: string | null;
  outcome_status: string | null;
  outcome_notes: string | null;
  status: string;
  rationale: string;
  created_at: Date;
}

/**
 * Live decisions: not superseded/deprecated by status or pointer, not demoted by a declared
 * supersedes edge, and not refuted (outcome_status='failed'). Newest first, bounded by `max`.
 */
export async function selectLiveBriefingDecisionRows(
  q: Queryable,
  projectId: string,
  max: number,
): Promise<LiveBriefingDecisionRow[]> {
  const res = await q.query(
    `SELECT d.id, d.title, d.rationale, d.decision_type, d.superseded_by, d.outcome_status,
            d.tags, d.metadata, d.decision_date AS created_at
       FROM technical_decisions d
      WHERE d.project_id = $1 AND d.archived_at IS NULL
        AND d.status NOT IN ('superseded', 'deprecated') AND d.superseded_by IS NULL
        AND d.outcome_status IS DISTINCT FROM 'failed'
        AND NOT EXISTS (SELECT 1 ${DECLARED_SUPERSEDES_EDGE_INTO_D})
      ORDER BY d.decision_date DESC, d.id DESC
      LIMIT $2`,
    [projectId, max, BELIEF_EDGE_CREATED_BY],
  );
  return res.rows;
}

/**
 * Dead-end decisions: superseded or deprecated by status, a named supersessor (pointer or
 * declared edge), or refuted. Newest first, bounded by `max`. `superseded_by_edge` is the
 * newest declared edge's replacement, so the reason can name it when no pointer exists.
 */
export async function selectDeadEndDecisionRows(
  q: Queryable,
  projectId: string,
  max: number,
): Promise<DeadEndDecisionRow[]> {
  const res = await q.query(
    `SELECT d.id, d.title, d.superseded_by,
            (SELECT l.from_id ${DECLARED_SUPERSEDES_EDGE_INTO_D}
              ORDER BY l.created_at DESC, l.from_id DESC
              LIMIT 1) AS superseded_by_edge,
            d.superseded_reason, d.outcome_status, d.outcome_notes,
            d.status, d.rationale, d.decision_date AS created_at
       FROM technical_decisions d
      WHERE d.project_id = $1 AND d.archived_at IS NULL
        AND (d.status IN ('superseded', 'deprecated')
             OR d.superseded_by IS NOT NULL
             OR d.outcome_status = 'failed'
             OR EXISTS (SELECT 1 ${DECLARED_SUPERSEDES_EDGE_INTO_D}))
      ORDER BY d.decision_date DESC, d.id DESC
      LIMIT $2`,
    [projectId, max, BELIEF_EDGE_CREATED_BY],
  );
  return res.rows;
}
