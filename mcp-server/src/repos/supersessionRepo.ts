/**
 * supersessionRepo — the ONE writer of a decision's supersession pointer (superseded_by,
 * superseded_date, status). The declared replacement -> replaced edge is minted by
 * services/decisionSupersession.ts on the same client, inside the unit of work the caller opened
 * (services/decisionUpdateUow.ts, services/linkEdgeUow.ts). This file opens no transaction.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** Point decision `decisionId` at its replacement. Returns the updated row, or null when absent. */
export async function markDecisionSuperseded(
  q: Queryable,
  p: { decisionId: string; replacementId: string },
): Promise<any | null> {
  const res = await q.query(
    `UPDATE technical_decisions
        SET superseded_by = $2,
            superseded_date = CURRENT_TIMESTAMP,
            status = 'superseded',
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
    [p.decisionId, p.replacementId],
  );
  return res.rows[0] ?? null;
}

/**
 * Clear decision `decisionId`'s supersession pointer (superseded_by, superseded_date). Status
 * stays the caller's. Returns the updated row, or null when the decision had no pointer.
 */
export async function clearDecisionSupersededPointer(q: Queryable, decisionId: string): Promise<any | null> {
  const res = await q.query(
    `UPDATE technical_decisions
        SET superseded_by = NULL,
            superseded_date = NULL,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND superseded_by IS NOT NULL
      RETURNING *`,
    [decisionId],
  );
  return res.rows[0] ?? null;
}
