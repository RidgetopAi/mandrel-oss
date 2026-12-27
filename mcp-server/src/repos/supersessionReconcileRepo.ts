/**
 * supersessionReconcileRepo — the SQL home of the supersession reconcile's read. Two SELECTs,
 * nothing else: every `supersedes` edge whose target is a decision, and every decision that
 * takes part in supersession. The Queryable is REQUIRED (no default, so a caller cannot reach
 * for the process pool by accident) and no env is read. Classification lives in
 * services/supersessionClassify.ts; minting in services/supersessionReconcile.ts.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import type { SupersessionState } from '../types/supersession.js';

const EDGES_SQL = `
  SELECT l.id::text AS id, l.from_id::text AS from_id, l.from_type, l.to_id::text AS to_id,
         l.mint_via
    FROM links l
   WHERE l.edge_type = 'supersedes' AND l.to_type = 'decision'
   ORDER BY l.created_at, l.id`;

// A decision takes part when it is superseded, carries a pointer, is a pointer's target, or
// is an end of a supersedes edge into a decision. `archived` is a boolean over archived_at.
const DECISIONS_SQL = `
  SELECT d.id::text AS id, d.project_id::text AS project_id, d.status,
         d.superseded_by::text AS superseded_by, (d.archived_at IS NOT NULL) AS archived
    FROM technical_decisions d
   WHERE d.status = 'superseded'
      OR d.superseded_by IS NOT NULL
      OR d.id IN (SELECT t.superseded_by FROM technical_decisions t WHERE t.superseded_by IS NOT NULL)
      OR d.id IN (SELECT l.from_id FROM links l WHERE l.edge_type = 'supersedes' AND l.to_type = 'decision')
      OR d.id IN (SELECT l.to_id FROM links l WHERE l.edge_type = 'supersedes' AND l.to_type = 'decision')
   ORDER BY d.id`;

export async function readSupersessionState(db: Queryable): Promise<SupersessionState> {
  const edges = await db.query(EDGES_SQL);
  const decisions = await db.query(DECISIONS_SQL);
  return {
    edges: edges.rows.map((r) => ({
      id: r.id,
      fromId: r.from_id,
      fromType: r.from_type,
      toId: r.to_id,
      mintVia: r.mint_via ?? null,
    })),
    decisions: decisions.rows.map((r) => ({
      id: r.id,
      projectId: r.project_id ?? null,
      status: r.status ?? null,
      supersededBy: r.superseded_by ?? null,
      archived: r.archived === true,
    })),
  };
}
