/**
 * decisionArchive — decision_delete and decision_restore end to end: the archive and restore UPDATEs, each with
 * its op_events row in one unit of work when the call carries a CallContext (see archiveUow.ts), and the
 * not-found / already-archived classification after the unit has ended.
 * Moved out of handlers/decisions.ts; the statements and responses are unchanged.
 */
import type { Pool } from 'pg';
import { runArchiveWrite, archiveCallOf, type ArchiveRouteContext } from './archiveUow.js';
import { archiveDecisionRow, probeDecisionArchived, restoreDecisionRow, probeDecisionExists } from '../repos/decisionsRepo.js';

/** Result of a decision soft-delete archive/restore. */
export interface DecisionArchiveResult {
  found: boolean;
  alreadyArchived?: boolean;
  id?: string;
  archivedAt?: string | Date | null;
}

/**
 * SOFT-DELETE / ARCHIVE a decision. Sets archived_at = now(), SCOPED to `projectId` (cannot archive another
 * project's decision). REVERSIBLE — the row is NOT hard-deleted; it disappears only from the DEFAULT
 * decision_search (which filters archived_at IS NULL). Idempotent. `decisionId` is a full UUID.
 */
export async function archiveDecisionOp(
  pool: Pool, decisionId: string, projectId: string, routeContext?: ArchiveRouteContext,
): Promise<DecisionArchiveResult> {
  // With a CallContext the UPDATE and its op_events row commit together; a call that flipped nothing writes no event.
  const updated = await runArchiveWrite('decision_delete', pool, projectId, archiveCallOf(routeContext), async (q) =>
    (await archiveDecisionRow(q, decisionId, projectId)).rows[0]);
  if (updated) {
    return { found: true, alreadyArchived: false, id: updated.id, archivedAt: updated.archived_at };
  }
  const probe = await probeDecisionArchived(pool, decisionId, projectId);
  if (probe.rows.length === 0) return { found: false };
  return { found: true, alreadyArchived: true, id: probe.rows[0].id, archivedAt: probe.rows[0].archived_at };
}

/** RESTORE (un-archive) a decision. Clears archived_at back to NULL, project-scoped. Idempotent. Mirror of archiveDecisionOp. */
export async function restoreDecisionOp(
  pool: Pool, decisionId: string, projectId: string, routeContext?: ArchiveRouteContext,
): Promise<DecisionArchiveResult> {
  const updated = await runArchiveWrite('decision_restore', pool, projectId, archiveCallOf(routeContext), async (q) =>
    (await restoreDecisionRow(q, decisionId, projectId)).rows[0]);
  if (updated) {
    return { found: true, alreadyArchived: false, id: updated.id, archivedAt: null };
  }
  const probe = await probeDecisionExists(pool, decisionId, projectId);
  if (probe.rows.length === 0) return { found: false };
  return { found: true, alreadyArchived: true, id: probe.rows[0].id, archivedAt: null };
}
