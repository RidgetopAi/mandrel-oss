/**
 * taskClaimErrors — the typed refusal an ordinary fenced write raises (moved out of taskClaim.ts, which
 * re-exports it, so every existing import keeps working).
 */
import type { FenceRejectionReason } from './taskClaim.js';

/**
 * Thrown when an ordinary write (task_update / task_delete / task_bulk_update) is refused by
 * the claim fence (SPEC §6.5, widened by an earlier task). Carries the typed reason + the
 * holder so the route can render an ACTIONABLE error that points the caller at `claim`.
 *
 * The four reasons, and what each tells the caller to DO:
 *   held           — a live claim exists and you presented NO token. Claim it, or force.
 *   claim-mismatch — a live claim exists and your token is NOT it. Someone else owns the task
 *                    right now; wait for the lease, or force.
 *   claim-expired  — your token is still on the row but its lease ran out. Nobody took over;
 *                    re-claim (allowedStatuses: ['todo','in_progress']) to continue.
 *   claim-lost     — no live claim matches your token and the row does not carry it (released,
 *                    superseded, or never real). Re-claim before writing.
 */
export class TaskClaimFencedError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly reason: FenceRejectionReason,
    public readonly holder: string | null,
    public readonly expiresAt: Date | null,
    public readonly presentedClaimId?: string,
  ) {
    super(TaskClaimFencedError.messageFor(taskId, reason, holder, expiresAt));
    this.name = 'TaskClaimFencedError';
  }

  private static messageFor(
    taskId: string,
    reason: FenceRejectionReason,
    holder: string | null,
    expiresAt: Date | null,
  ): string {
    const until = expiresAt ? ` until ${expiresAt.toISOString()}` : '';
    switch (reason) {
      case 'claim-mismatch':
        return (
          `Claim mismatch on task ${taskId}: a LIVE claim held by '${holder ?? 'unknown'}'${until} ` +
          `exists and the claimId you presented is not it. Nothing was changed. Wait for the ` +
          `lease, have the holder release it, or override deliberately with force:true (audited).`
        );
      case 'claim-expired':
        return (
          `Claim expired on task ${taskId}: the claimId you presented is still on the row but its ` +
          `lease has run out, so it is no longer ownership. Nothing was changed. Re-claim the task ` +
          `(task claim, allowedStatuses widened to its current status) to continue.`
        );
      case 'claim-lost':
        return (
          `Claim lost on task ${taskId}: the claimId you presented does not match any claim on this ` +
          `task (it was released, superseded, or never issued for it). Nothing was changed. ` +
          `Re-claim before writing.`
        );
      case 'held':
      default:
        return (
          `Task ${taskId} is claimed by '${holder ?? 'unknown'}'${until}. While a claim is LIVE, ` +
          `EVERY task_update write is fenced — acquire the claim first, or pass the claimId you hold.`
        );
    }
  }
}
