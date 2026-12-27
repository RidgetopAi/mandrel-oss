/**
 * taskArchive — task_delete and task_restore end to end: the claim-fenced archive UPDATE and the restore UPDATE,
 * each with its op_events row in one unit of work when the call carries a CallContext (see archiveUow.ts), and
 * the not-found / already-archived / claim-held classification after the unit has ended.
 * Moved out of handlers/tasks.ts; the statements and responses are unchanged.
 */
import type { Pool } from 'pg';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';
import { effectiveForce, taskClaimService } from './taskClaim.js';
import { ambientTokenRole } from './effectiveProjectScope.js';
import { runArchiveWrite, archiveCallOf, type ArchiveRouteContext } from './archiveUow.js';
import { archiveTaskReturning, probeTaskForArchive, restoreTaskReturning, probeTaskExists } from '../repos/tasksRepo.js';

/** Result of a task soft-delete archive/restore. */
export interface TaskArchiveResult {
    found: boolean;
    alreadyArchived?: boolean;
    id?: string;
    archivedAt?: string | Date | null;
    /** ATOMIC TASK CLAIM (SPEC §6.8): the archive was REFUSED — a live claim holds this task. */
    claimHeld?: boolean;
    /** Who holds it (attribution only). */
    claimActor?: string | null;
    /** When that claim expires. */
    claimExpiresAt?: string | Date | null;
}

export async function archiveTaskOp(
    pool: Pool, taskId: string, projectId: string, rawForce?: boolean, routeContext?: ArchiveRouteContext,
): Promise<TaskArchiveResult> {
    // an earlier change: under enforce a role-scoped token's force is ignored (see effectiveForce) —
    // task_delete is a force site like task_update / task_bulk_update.
    const force = effectiveForce(rawForce, ambientTokenRole());
    // ── CLAIM AWARENESS (SPEC §6.8) ───────────────────────────────
    // Archiving checked ONLY `archived_at IS NULL`, so it happily archived a task another
    // worker was actively holding — leaving the holder with a task that has silently left
    // the board. REFUSE by default (with `claimHeld` as a distinct typed outcome, so the
    // route can say WHY rather than reporting a bare "already archived"); `force: true` is
    // the audited human override, same machinery as the §6.5 escape hatch.
    const fencing = TASK_CLAIM_CONFIG.enabled && !force;
    const preImage = TASK_CLAIM_CONFIG.enabled && force ? await taskClaimService.probe(taskId) : null;
    // With a CallContext the UPDATE and its op_events row commit together. A call the claim fence refuses (or that
    // finds the task already archived) flips nothing, writes no event, and is classified below, after the unit ended.
    const updated = await runArchiveWrite('task_delete', pool, projectId, archiveCallOf(routeContext), (q) =>
        archiveTaskReturning(
            q, taskId, projectId,
            fencing ? ' AND (claim_id IS NULL OR claim_expires_at <= now())' : ''
        ));
    if (updated) {
        if (preImage) {
            await taskClaimService.recordForceOverride(taskId, 'task_delete', undefined, preImage);
        }
        return { found: true, alreadyArchived: false, id: updated.id, archivedAt: updated.archived_at };
    }
    const row = await probeTaskForArchive(pool, taskId, projectId);
    if (!row) return { found: false };
    // Distinguish "the fence refused it" from "it was already archived" — reporting the
    // former as the latter would be a phantom success in a different costume.
    if (fencing && row.claim_live && !row.archived_at) {
        await taskClaimService.fenceRejection(taskId, undefined, undefined, 'task_delete');
        return {
            found: true,
            alreadyArchived: false,
            claimHeld: true,
            claimActor: row.claim_actor,
            claimExpiresAt: row.claim_expires_at,
            id: row.id,
            archivedAt: null,
        };
    }
    return { found: true, alreadyArchived: true, id: row.id, archivedAt: row.archived_at };
}

/**
 * RESTORE (un-archive) a task. Clears archived_at back to NULL,
 * project-scoped. Idempotent. Mirror of archiveTask.
 */
export async function restoreTaskOp(
    pool: Pool, taskId: string, projectId: string, routeContext?: ArchiveRouteContext,
): Promise<TaskArchiveResult> {
    // CLAIM AWARENESS (SPEC §6.8): a task coming back from the archive
    // must not carry a STALE claim with it — whoever held it moved on long ago, and a
    // resurrected lease would fence the very people restoring the task. Clear it.
    const clearStaleClaim = TASK_CLAIM_CONFIG.enabled
        ? ', claim_id = NULL, claim_actor = NULL, claim_expires_at = NULL'
        : '';
    const updated = await runArchiveWrite('task_restore', pool, projectId, archiveCallOf(routeContext), (q) =>
        restoreTaskReturning(q, taskId, projectId, clearStaleClaim));
    if (updated) {
        return { found: true, alreadyArchived: false, id: updated.id, archivedAt: null };
    }
    const probe = await probeTaskExists(pool, taskId, projectId);
    if (!probe) return { found: false };
    return { found: true, alreadyArchived: true, id: probe.id, archivedAt: null };
}
