/**
 * projectsRepo — the SQL home of the project record statements that used to sit in
 * handlers/project.ts, handlers/context.ts,
 * services/projectSwitchValidator.ts, services/projectCascade.ts and
 * services/session/domain/lifecycle/projectResolution.ts. Every function takes a REQUIRED
 * Queryable first (no default) and reads no env. Moved verbatim: same SQL text, same
 * interpolated identifiers, same parameter order; the caller passes the pool or client it
 * used for that statement before the move.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

// ---------------------------------------------------------------------------
// handlers/project.ts
// ---------------------------------------------------------------------------

/** Every projects row (non-aggregate columns), plus `context_count` when `includeStats`. */
export async function listProjectRows(q: Queryable, includeStats: boolean, includeArchived: boolean) {
  let sql = `
        SELECT 
          p.id, p.name, p.description, p.status, 
          p.created_at, p.updated_at, p.git_repo_url, 
          p.root_directory, p.metadata
      `;

  if (includeStats) {
    // SOFT-DELETE: count only LIVE contexts, so `contextCount` means the
    // same thing context_search returns. A correlated count(*) subquery (not a LEFT JOIN +
    // COUNT(c.id)) so a project with no contexts still yields its row with 0, and the
    // live-contexts index can serve the count.
    sql += `, (SELECT count(*) FROM contexts c WHERE c.project_id = p.id${includeArchived ? '' : ' AND c.archived_at IS NULL'}) AS context_count`;
  }

  sql += ` FROM projects p`;

  // TOTAL ORDER. `p.id DESC` is the PRIMARY KEY tiebreaker: `updated_at` is neither unique nor
  // stable, and this list is PAGED across separate tool calls that each re-run this query.
  sql += ` ORDER BY p.updated_at DESC, p.id DESC`;

  return q.query(sql);
}

/** The id of the project with this exact name (createProject's uniqueness check). */
export async function readProjectIdByName(q: Queryable, name: string) {
  return q.query('SELECT id FROM projects WHERE name = $1', [name]);
}

/** Re-point a session at a project; rowCount says whether the session row existed. */
export async function updateSessionProject(q: Queryable, projectId: string, sessionId: string) {
  return q.query(
    `UPDATE sessions SET project_id = $1 WHERE id = $2`,
    [projectId, sessionId]
  );
}

/**
 * UPDATE one project by id. `updateFields` are caller-built `column = $n` fragments and
 * `paramIndex` is the placeholder number of the trailing id in `values`.
 */
export async function updateProjectById(
  q: Queryable,
  updateFields: string[],
  paramIndex: number,
  values: unknown[],
) {
  const sql = `
        UPDATE projects 
        SET ${updateFields.join(', ')}
        WHERE id = $${paramIndex}
        RETURNING *
      `;

  return q.query(sql, values);
}

// ---------------------------------------------------------------------------
// handlers/context.ts
// ---------------------------------------------------------------------------

/** The project id for a UUID (`isUuid`) or a name. */
export async function readProjectIdByIdentifier(q: Queryable, isUuid: boolean, identifier: string) {
  return q.query(
    isUuid
      ? 'SELECT id FROM projects WHERE id = $1'
      : 'SELECT id FROM projects WHERE name = $1',
    [identifier]
  );
}

// ---------------------------------------------------------------------------
// services/projectSwitchValidator.ts
// ---------------------------------------------------------------------------

/** The session row the switch validator inspects. */
export async function readSessionForSwitch(q: Queryable, sessionId: string) {
  const sessionQuery = `
        SELECT id, project_id, started_at, ended_at, agent_type, title, description
        FROM sessions 
        WHERE id = $1
      `;
  return q.query(sessionQuery, [sessionId]);
}

/**
 * Context-operations probe: the target project's context count.
 *
 * SOFT-DELETE-EXEMPT: this is a CONNECTIVITY PROBE, not a reported population — it
 * answers "can this session read the contexts table for the target project" and the
 * number lands only in validation metadata, never on a tool surface a user reads.
 * Filtering archived rows here would narrow what the probe touches without making any
 * reported number more honest.
 */
export async function countTargetProjectContexts(q: Queryable, targetProjectId: string) {
  const testQuery = `
        SELECT COUNT(*) as context_count 
        FROM contexts 
        WHERE project_id = $1
      `;

  return q.query(testQuery, [targetProjectId]);
}

// ---------------------------------------------------------------------------
// services/projectCascade.ts
// ---------------------------------------------------------------------------

/** One catalog-discovered cascading child table, as the count statement needs it. */
export interface CascadeCountTable {
  sqlLabel: string;
  sqlRelation: string;
  sqlColumns: readonly string[];
}

/**
 * ONE branch per TABLE; every cascading FK column on that table is ORed, so a row is counted
 * once however many of its columns point at the victim.
 * SOFT-DELETE-EXEMPT: this counts the BLAST RADIUS of a project delete, and an archived
 * row is still a row that the FK cascade will destroy. Filtering archived rows out here
 * would under-report what the operator is about to lose, which is the opposite of this
 * probe's purpose — it exists to make a destructive action's cost visible before it runs.
 * (The relation is interpolated from the FK catalog, so the sweep cannot read the target.)
 */
export async function countCascadeChildRows(
  q: Queryable,
  children: readonly CascadeCountTable[],
  projectId: string,
) {
  const sql = children
    .map(
      (t) =>
        `SELECT ${t.sqlLabel} AS t, COUNT(*)::int AS n FROM ${t.sqlRelation} WHERE ` +
        t.sqlColumns.map((c) => `${c} = $1`).join(' OR ')
    )
    .join(' UNION ALL ');

  return q.query(sql, [projectId]);
}

// ---------------------------------------------------------------------------
// services/session/domain/lifecycle/projectResolution.ts
// ---------------------------------------------------------------------------

/** The newest project named aidis-bootstrap. */
export async function readBootstrapProject(q: Queryable) {
  const systemDefaultSql = `
      SELECT id, name
      FROM projects 
      WHERE name = 'aidis-bootstrap'
      ORDER BY created_at DESC
      LIMIT 1
    `;

  return q.query(systemDefaultSql);
}

/** INSERT a project row with its parameters in order: id, name, description, metadata, created_at. */
export async function insertSessionFallbackProject(q: Queryable, projectParams: unknown[]) {
  const createProjectSql = `
      INSERT INTO projects (
        id, name, description, metadata, created_at
      ) VALUES ($1, $2, $3, $4, $5)
      RETURNING id
    `;

  return q.query(createProjectSql, projectParams);
}

/** The newest project of any kind (emergency fallback). */
export async function readNewestProjectId(q: Queryable) {
  const anyProjectSql = `SELECT id FROM projects ORDER BY created_at DESC LIMIT 1`;
  return q.query(anyProjectSql);
}
