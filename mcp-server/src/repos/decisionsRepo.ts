/**
 * decisionsRepo — the sanctioned SQL home for twelve `technical_decisions` statements moved
 * VERBATIM out of handlers/decisions.ts: same SQL text, same parameters in the same order.
 * The parameter ORDER lives only here; callers pass named values objects.
 *
 * Every function takes a REQUIRED Queryable first (no default, so a unit of work cannot reach
 * for the process pool by accident). This module reads no env: the embedding column is passed
 * in by the caller.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

export interface InsertDecisionValues {
  projectId: string;
  sessionId: string | null;
  decisionType: string;
  title: string;
  description: string;
  rationale: string;
  problemStatement: string | null;
  successCriteria: string | null;
  /** JSON text of the alternatives array. */
  alternativesConsideredJson: string;
  decidedBy: string | null;
  stakeholders: string[];
  impactLevel: string;
  affectedComponents: string[];
  tags: string[];
  category: string | null;
  /** null COALESCEs to 'planned'. */
  implementationStatus: string | null;
  /** null COALESCEs to 'unknown'. */
  outcomeStatus: string | null;
  outcomeNotes: string | null;
  lessonsLearned: string | null;
  /** pgvector text form, or null when the embedder failed (degraded persist). */
  embeddingLiteral: string | null;
  /** JSON text of the metadata object, or null (COALESCEs to '{}'). */
  metadataJson: string | null;
  /** null COALESCEs to 'decided'. */
  answerStatus: string | null;
  question: string | null;
  /** JSON text of the options array, or null (COALESCEs to '[]'). */
  optionsJson: string | null;
  deadline: string | Date | null;
}

export async function insertDecision(
  q: Queryable,
  embedColumn: string,
  v: InsertDecisionValues,
): Promise<{ rows: any[] }> {
  return q.query(`
        INSERT INTO technical_decisions (
          project_id, session_id, decision_type, title, description, rationale,
          problem_statement, success_criteria, alternatives_considered,
          decided_by, stakeholders, impact_level, affected_components,
          tags, category, implementation_status,
          outcome_status, outcome_notes, lessons_learned, ${embedColumn}, metadata,
          answer_status, question, options, deadline
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
          COALESCE($16, 'planned'), COALESCE($17, 'unknown'), $18, $19, $20::vector,
          COALESCE($21, '{}'::jsonb),
          COALESCE($22, 'decided'), $23, COALESCE($24, '[]'::jsonb), $25)
        RETURNING *
      `, [
    v.projectId,
    v.sessionId,
    v.decisionType,
    v.title,
    v.description,
    v.rationale,
    v.problemStatement,
    v.successCriteria,
    v.alternativesConsideredJson,
    v.decidedBy,
    v.stakeholders,
    v.impactLevel,
    v.affectedComponents,
    v.tags,
    v.category,
    v.implementationStatus,
    v.outcomeStatus,
    v.outcomeNotes,
    v.lessonsLearned,
    v.embeddingLiteral,
    v.metadataJson,
    v.answerStatus,
    v.question,
    v.optionsJson,
    v.deadline,
  ]);
}

/** updateDecision's open-shape read: the merged-row question/options. */
export async function readDecisionOpenShape(q: Queryable, decisionId: string): Promise<{ rows: any[] }> {
  return q.query(
    `SELECT question, options FROM technical_decisions WHERE id = $1`,
    [decisionId],
  );
}

/** updateDecision's re-embed write. */
export async function setDecisionEmbedding(
  q: Queryable,
  embedColumn: string,
  literal: string | null,
  decisionId: string,
): Promise<void> {
  await q.query(
    `UPDATE technical_decisions SET ${embedColumn} = $1::vector WHERE id = $2`,
    [literal, decisionId],
  );
}

/** answerDecision's read. */
export async function readDecisionForAnswer(q: Queryable, decisionId: string): Promise<{ rows: any[] }> {
  return q.query(
    `SELECT answer_status, options, alternatives_considered FROM technical_decisions WHERE id = $1`,
    [decisionId],
  );
}

export interface AnswerDecisionValues {
  decisionId: string;
  option: string;
  answeredBy: string | null;
  note: string | null;
  /** JSON text of the alternatives array. */
  alternativesConsideredJson: string;
}

/** answerDecision's guarded UPDATE (zero rows when the decision is already decided). */
export async function answerDecisionRow(q: Queryable, v: AnswerDecisionValues): Promise<{ rows: any[] }> {
  return q.query(
    `UPDATE technical_decisions
          SET chosen = $1,
              answered_at = CURRENT_TIMESTAMP,
              answered_by = $2,
              answer_status = 'decided',
              answer_note = $3,
              alternatives_considered = $4::jsonb,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $5 AND answer_status <> 'decided'
        RETURNING *`,
    [v.option, v.answeredBy, v.note, v.alternativesConsideredJson, v.decisionId],
  );
}

/** discussDecision's read. */
export async function readDecisionForDiscuss(q: Queryable, decisionId: string): Promise<{ rows: any[] }> {
  return q.query(
    `SELECT answer_status, answer_note FROM technical_decisions WHERE id = $1`,
    [decisionId],
  );
}

/** discussDecision's guarded UPDATE (zero rows when the decision is already decided). */
export async function discussDecisionRow(
  q: Queryable,
  decisionId: string,
  mergedNote: string | null,
): Promise<{ rows: any[] }> {
  return q.query(
    `UPDATE technical_decisions
          SET answer_status = 'discussing',
              answer_note = $1,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $2 AND answer_status <> 'decided'
        RETURNING *`,
    [mergedNote, decisionId],
  );
}

/** getDecisionById's read, with its optional project filter. */
export async function getDecisionRowById(
  q: Queryable,
  decisionId: string,
  projectId?: string,
): Promise<{ rows: any[] }> {
  const params: any[] = [decisionId];
  let sql = `SELECT * FROM technical_decisions WHERE id = $1`;
  if (projectId) {
    sql += ` AND project_id = $2`;
    params.push(projectId);
  }
  return q.query(sql, params);
}

export async function archiveDecisionRow(q: Queryable, decisionId: string, projectId: string): Promise<{ rows: any[] }> {
  return q.query(
    `UPDATE technical_decisions SET archived_at = now()
       WHERE id = $1 AND project_id = $2 AND archived_at IS NULL
       RETURNING id::text AS id, archived_at`,
    [decisionId, projectId],
  );
}

export async function probeDecisionArchived(q: Queryable, decisionId: string, projectId: string): Promise<{ rows: any[] }> {
  return q.query(
    `SELECT id::text AS id, archived_at FROM technical_decisions WHERE id = $1 AND project_id = $2`,
    [decisionId, projectId],
  );
}

export async function restoreDecisionRow(q: Queryable, decisionId: string, projectId: string): Promise<{ rows: any[] }> {
  return q.query(
    `UPDATE technical_decisions SET archived_at = NULL
       WHERE id = $1 AND project_id = $2 AND archived_at IS NOT NULL
       RETURNING id::text AS id`,
    [decisionId, projectId],
  );
}

export async function probeDecisionExists(q: Queryable, decisionId: string, projectId: string): Promise<{ rows: any[] }> {
  return q.query(
    `SELECT id::text AS id FROM technical_decisions WHERE id = $1 AND project_id = $2`,
    [decisionId, projectId],
  );
}

export interface UpdateDecisionStatement {
  /** The handler-built `col = $N` clauses, `updated_at = CURRENT_TIMESTAMP` last. */
  setClauses: string[];
  /** The bound values: one per placeholder in setClauses, then the decision id. */
  values: unknown[];
  /** The 1-based parameter index of the decision id (the last value). */
  idParamIndex: number;
}

/** updateDecision's dynamic `UPDATE ... RETURNING *`. */
export async function updateDecisionReturning(
  q: Queryable,
  stmt: UpdateDecisionStatement,
): Promise<{ rows: any[] }> {
  const sql = `
        UPDATE technical_decisions 
        SET ${stmt.setClauses.join(', ')}
        WHERE id = $${stmt.idParamIndex}
        RETURNING *
      `;
  return q.query(sql, stmt.values);
}

/**
 * SOFT-DELETE: the ONE archived predicate, built once per stats call and interpolated into
 * every aggregate below. A CONSTANT (no caller input reaches it); the `td.` variant exists
 * only because the by-project aggregate joins and needs the qualified column.
 */
function archivedPredicate(includeArchived: boolean): { plain: string; qualified: string } {
  return {
    plain: includeArchived ? '' : ' AND archived_at IS NULL',
    qualified: includeArchived ? '' : ' AND td.archived_at IS NULL',
  };
}

/** Stats: total decisions in the project. */
export async function countDecisionsInProject(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
): Promise<{ rows: any[] }> {
  const archivedFilter = archivedPredicate(includeArchived).plain;
  return q.query(`SELECT COUNT(*) as count FROM technical_decisions WHERE project_id = $1${archivedFilter}`, [projectId]);
}

/** Stats: decisions by type. */
export async function countDecisionsByType(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
): Promise<{ rows: any[] }> {
  const archivedFilter = archivedPredicate(includeArchived).plain;
  return q.query(`
        SELECT decision_type, COUNT(*) as count
        FROM technical_decisions
        WHERE project_id = $1${archivedFilter}
        GROUP BY decision_type
        ORDER BY count DESC
      `, [projectId]);
}

/** Stats: decisions by status. */
export async function countDecisionsByStatus(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
): Promise<{ rows: any[] }> {
  const archivedFilter = archivedPredicate(includeArchived).plain;
  return q.query(`
        SELECT status, COUNT(*) as count
        FROM technical_decisions
        WHERE project_id = $1${archivedFilter}
        GROUP BY status
      `, [projectId]);
}

/** Stats: decisions by impact level. */
export async function countDecisionsByImpact(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
): Promise<{ rows: any[] }> {
  const archivedFilter = archivedPredicate(includeArchived).plain;
  return q.query(`
        SELECT impact_level, COUNT(*) as count
        FROM technical_decisions
        WHERE project_id = $1${archivedFilter}
        GROUP BY impact_level
        ORDER BY
          CASE impact_level
            WHEN 'critical' THEN 1
            WHEN 'high' THEN 2
            WHEN 'medium' THEN 3
            WHEN 'low' THEN 4
          END
      `, [projectId]);
}

/**
 * Stats: decisions by implementation_status, the BUILD lifecycle. NO value filter, so it sums
 * to the total. Ordered by the caller-supplied vocabulary's own lifecycle order via
 * array_position, a value outside it sorting last.
 */
export async function countDecisionsByImplementationStatus(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
  implementationStatuses: readonly string[],
): Promise<{ rows: any[] }> {
  const archivedFilter = archivedPredicate(includeArchived).plain;
  return q.query(`
        SELECT implementation_status, COUNT(*) as count
        FROM technical_decisions
        WHERE project_id = $1${archivedFilter}
        GROUP BY implementation_status
        ORDER BY array_position($2::text[], implementation_status) NULLS LAST
      `, [projectId, [...implementationStatuses]]);
}

/** Stats: outcome-status counts (the success-rate population; 'unknown' excluded). */
export async function countDecisionOutcomes(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
): Promise<{ rows: any[] }> {
  const archivedFilter = archivedPredicate(includeArchived).plain;
  return q.query(`
        SELECT outcome_status, COUNT(*) as count
        FROM technical_decisions
        WHERE project_id = $1 AND outcome_status != 'unknown'${archivedFilter}
        GROUP BY outcome_status
      `, [projectId]);
}

/** Stats: decisions made in the last 30 days. */
export async function countRecentDecisions(
  q: Queryable,
  projectId: string,
  includeArchived: boolean,
): Promise<{ rows: any[] }> {
  const archivedFilter = archivedPredicate(includeArchived).plain;
  return q.query(`
        SELECT COUNT(*) as count
        FROM technical_decisions
        WHERE project_id = $1 AND decision_date > NOW() - INTERVAL '30 days'${archivedFilter}
      `, [projectId]);
}

/**
 * Stats: decisions by project (with project names). GLOBAL, not project-scoped, but it still
 * takes the archived filter: a project whose decisions were all archived stops appearing.
 */
export async function countDecisionsByProject(
  q: Queryable,
  includeArchived: boolean,
): Promise<{ rows: any[] }> {
  const archivedFilterTd = archivedPredicate(includeArchived).qualified;
  return q.query(`
        SELECT p.name as project_name, COUNT(td.id) as count
        FROM technical_decisions td
        JOIN projects p ON td.project_id = p.id
        WHERE true${archivedFilterTd}
        GROUP BY p.id, p.name
        ORDER BY count DESC
      `);
}

/** Stats: total distinct projects with decisions (global; same archived filter). */
export async function countProjectsWithDecisions(
  q: Queryable,
  includeArchived: boolean,
): Promise<{ rows: any[] }> {
  const archivedFilter = archivedPredicate(includeArchived).plain;
  return q.query(`
        SELECT COUNT(DISTINCT project_id) as count
        FROM technical_decisions
        WHERE true${archivedFilter}
      `);
}

/** The duplicate check's trigram read: the single most similar same-type decision, or none. */
export async function findSimilarDecision(
  q: Queryable,
  projectId: string,
  decisionType: string,
  title: string,
): Promise<{ rows: any[] }> {
  return q.query(`
      SELECT * FROM technical_decisions 
      WHERE project_id = $1 AND decision_type = $2 
        AND similarity(title, $3) > 0.7
      -- 'id DESC' makes the pick reproducible. With several equally-similar
      -- titles above the floor, "which duplicate did it find" was decided by physical row
      -- order, so the same create could report a different existing decision run to run.
      ORDER BY similarity(title, $3) DESC, id DESC
      LIMIT 1
    `, [projectId, decisionType, title]);
}

/** decision_update, worked-here before-read: stored status / outcome / answer before the write. */
export async function readDecisionWorkedOnBefore(
  q: Queryable,
  decisionId: string,
): Promise<{ status: string; outcome_status: string; answer_status: string } | undefined> {
  const before = await q.query(
    'SELECT status, outcome_status, answer_status FROM technical_decisions WHERE id = $1',
    [decisionId]
  );
  return before.rows[0];
}

/** The title of one decision by id (undefined when the row is absent). */
export async function readDecisionTitle(q: Queryable, decisionId: string): Promise<string | undefined> {
  const r = await q.query('SELECT title FROM technical_decisions WHERE id = $1', [decisionId]);
  return r.rows[0]?.title;
}

/** Titles of many decisions by id, one query (rows for absent ids are simply not returned). */
export async function readDecisionTitlesByIds(
  q: Queryable,
  decisionIds: readonly string[]
): Promise<{ id: string; title: string | null }[]> {
  const r = await q.query(
    `SELECT id::text AS id, title FROM technical_decisions WHERE id = ANY($1::uuid[])`,
    [decisionIds]
  );
  return r.rows;
}
