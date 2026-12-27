/**
 * taskClaimRepo — the ONLY SQL home of the task-claim statements: the claim columns on `tasks`
 * and the `task_claim_events` audit table. Every function takes a REQUIRED Queryable first (no
 * default, so a unit of work cannot reach for the process pool by accident) and reads no env.
 *
 * The claim-fence predicate (claimFenceClause) lives here too. Transaction control is not here: the
 * claim ops run on `unitOfWork.run` (services/taskClaimUow.ts) at READ COMMITTED. The SQL below
 * is moved VERBATIM — the claim statement's single-UPDATE shape and the comments that argue its
 * correctness travel with it.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';

/**
 * THE CLAIM STATEMENT (SPEC §6.3) — ONE statement, never SELECT-then-UPDATE.
 *
 * Params:
 *   $1 taskId · $2 projectId · $3 freshClaimId (ALWAYS a server-minted uuid) · $4 actor ·
 *   $5 leaseSeconds · $6 allowedStatuses (text[]) · $7 presentedClaimId (re-entry, nullable) ·
 *   $8 expectedVersion (nullable) · $9 reentryStatuses (text[])
 *
 * THE TOKEN IS SERVER-MINTED, AND SQL — NOT THE CALLER — DECIDES THAT (SPEC §6.2).
 * $3 is a fresh uuid on EVERY call; $7 (whatever the caller presented) appears ONLY inside
 * predicates, never as a value that can be written. The `CASE` keeps the existing token if
 * and only if the presented one MATCHES a LIVE claim on this row — i.e. re-entry by the real
 * holder. Everything else (no token, a forged token, a token against an unclaimed or expired
 * row) writes $3. A caller therefore cannot PIN the row's lock key to a value it chose:
 * gating on the PRESENCE of a token instead of its MATCH is exactly the D2 decorative-lock
 * failure in a new costume (two workers deriving the same constant would both "hold" it).
 *
 * SAME RULE FOR THE STATUS GUARD. The D1 guard ($6) is mandatory; the re-entry widening ($9)
 * is a SECOND disjunct that carries the full `claim_id = $7 AND claim_expires_at > now()`
 * match with it — so `reentryStatuses` is unreachable by a caller that does not already hold
 * the live claim, which is precisely what claimConfig.reentryStatuses claims. It still cannot
 * reach a terminal status: completed/cancelled are in neither list.
 *
 * NOTE ON `claim_expires_at <= now()` (the spec's prose writes `<`): "expired" here and
 * "live" (`> now()`) in the fence predicates are exact complements, so the instant a lease
 * lands exactly on now() belongs to exactly one of them. With `<` that instant would be
 * NEITHER claimable nor writable — a one-microsecond hole. Same semantics, no gap.
 */
export const CLAIM_SQL = `
UPDATE tasks
   SET claim_id = CASE
                    WHEN claim_id = $7::uuid AND claim_expires_at > now() THEN claim_id
                    ELSE $3::uuid
                  END,
       claim_actor = $4,
       claim_expires_at = now() + ($5::int || ' seconds')::interval,
       status = 'in_progress',
       assigned_to = $4,
       started_at = COALESCE(started_at, now())
 WHERE id = $1::uuid
   AND project_id = $2::uuid
   AND archived_at IS NULL
   AND (
         status = ANY($6::text[])
         OR (claim_id = $7::uuid AND claim_expires_at > now() AND status = ANY($9::text[]))
       )
   AND (
         claim_id IS NULL
         OR claim_expires_at <= now()
         OR (claim_id = $7::uuid AND claim_expires_at > now())
       )
   AND ($8::int IS NULL OR version = $8::int)
RETURNING id::text AS id, version, claim_id::text AS claim_id, claim_actor,
          claim_expires_at, status
`;

/** Extend a LIVE claim you hold. Requires the matching token AND an un-expired lease. */
const RENEW_SQL = `
UPDATE tasks
   SET claim_expires_at = now() + ($4::int || ' seconds')::interval
 WHERE id = $1::uuid
   AND project_id = $2::uuid
   AND archived_at IS NULL
   AND claim_id = $3::uuid
   AND claim_expires_at > now()
RETURNING id::text AS id, version, claim_id::text AS claim_id, claim_actor,
          claim_expires_at, status
`;

/**
 * Release a claim you hold. Deliberately does NOT require the lease to still be live: if the
 * token still matches, nobody else has taken over, so letting the (possibly late) holder clean
 * up is strictly better than leaving a dead claim on the row. If someone DID take over, the
 * token no longer matches and this is a typed claim-lost.
 *
 * STATUS IS LEFT ALONE by this statement (it stays `in_progress`, since claiming set it there),
 * EXCEPT that a PUNCH at stage `releaseResetFromStage` (claimed) is returned to
 * `releaseResetToStage` (ready) — and the stage trigger re-derives status from it.
 * Release gives back OWNERSHIP, it does not roll back the work's lifecycle state — guessing
 * a status to revert to would silently rewrite history the holder may have advanced. The
 * consequence the next worker sees: a released task is `in_progress`, so a default claim
 * (`allowedStatuses: ['todo']`) returns `wrong-status` — reclaim it with
 * `allowedStatuses: ['todo','in_progress']`, or set the status back explicitly before
 * releasing. This is stated in the task_release examples (handlers/navigation.ts).
 */
const RELEASE_SQL = `
UPDATE tasks
   SET claim_id = NULL, claim_actor = NULL, claim_expires_at = NULL,
       stage = CASE WHEN stage = $4 AND jsonb_typeof(metadata -> $6) = 'object' THEN $5 ELSE stage END
 WHERE id = $1::uuid
   AND project_id = $2::uuid
   AND claim_id = $3::uuid
RETURNING id::text AS id, version, claim_actor, status, stage
`;

const PROBE_SQL = `
SELECT id::text AS id, project_id::text AS project_id, status, version, assigned_to,
       claim_id::text AS claim_id, claim_actor, claim_expires_at, archived_at,
       (claim_id IS NOT NULL AND claim_expires_at > now()) AS claim_live
  FROM tasks
 WHERE id = $1::uuid
`;

const EVENT_INSERT_SQL = `
INSERT INTO task_claim_events
  (task_id, project_id, event_type, outcome, actor, claim_id, previous_claim_id,
   old_version, new_version, reason, lease_seconds, expires_at, metadata)
VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7::uuid, $8, $9, $10, $11, $12, $13::jsonb)
RETURNING id::text AS id
`;

export type ClaimRow = Record<string, any>;

/** Params of the claim statement, in $1..$9 order. */
export interface ClaimParams {
  taskId: string;
  projectId: string;
  freshClaimId: string;
  actor: string;
  leaseSeconds: number;
  allowedStatuses: string[];
  presentedClaimId: string | null;
  expectedVersion: number | null;
  reentryStatuses: string[];
}

/** Run the single claim UPDATE. Caller owns the transaction. */
export async function claimTask(q: Queryable, p: ClaimParams) {
  return q.query(CLAIM_SQL, [
    p.taskId,
    p.projectId,
    p.freshClaimId,
    p.actor,
    p.leaseSeconds,
    p.allowedStatuses,
    p.presentedClaimId,
    p.expectedVersion,
    p.reentryStatuses,
  ]);
}

export async function renewClaim(
  q: Queryable,
  p: { taskId: string; projectId: string; claimId: string; leaseSeconds: number },
) {
  return q.query(RENEW_SQL, [p.taskId, p.projectId, p.claimId, p.leaseSeconds]);
}

export async function releaseClaim(
  q: Queryable,
  p: {
    taskId: string;
    projectId: string;
    claimId: string;
    resetFromStage: string;
    resetToStage: string;
    punchMetadataKey: string;
  },
) {
  return q.query(RELEASE_SQL, [
    p.taskId, p.projectId, p.claimId,
    p.resetFromStage, p.resetToStage, p.punchMetadataKey,
  ]);
}

export async function probeTask(q: Queryable, taskId: string) {
  return q.query(PROBE_SQL, [taskId]);
}

/** Insert an audit event; `params` is the 13-element array in $1..$13 order. */
export async function insertClaimEvent(q: Queryable, params: unknown[]) {
  return q.query(EVENT_INSERT_SQL, params);
}

export async function listClaimEvents(q: Queryable, taskId: string, limit: number) {
  return q.query(
    `SELECT id::text AS id, task_id::text AS task_id, event_type, outcome, actor,
              claim_id::text AS claim_id, previous_claim_id::text AS previous_claim_id,
              old_version, new_version, reason, lease_seconds, expires_at, metadata, occurred_at
         FROM task_claim_events
        WHERE task_id = $1::uuid
        ORDER BY occurred_at DESC, id DESC
        LIMIT $2`,
    [taskId, limit],
  );
}

export async function pruneClaimEvents(q: Queryable, days: number) {
  return q.query(
    `DELETE FROM task_claim_events WHERE occurred_at < now() - ($1::int || ' days')::interval`,
    [days],
  );
}

/* ═══════════════════════════════════════════════════════════════════════════════════════
 * Claim-fence predicate (SPEC §6.5, widened by an earlier task) — shared by task_update /
 * bulk / archive
 * ═══════════════════════════════════════════════════════════════════════════════════════ */

/**
 * Build the WHERE fragment that fences an ordinary task write.
 *
 * POPULATION: this fences EVERY mutating write, not a curated field list.
 * The first build fenced only `status`/`assignedTo` ("ownership fields") and that shape was
 * the hole: a caller carrying a FORGED claimId that touched only `progress`/`metadata` was
 * accepted and persisted during someone else's live claim, and an invalid token on an
 * unclaimed task was silently ignored. A field list is a population the next field addition
 * silently escapes (CLASSES.md C3); the whole statement is the choke point, so the whole
 * statement is fenced. There is deliberately NO `touchesOwnership()` predicate anymore.
 *
 *   • token presented → `claim_id = $n AND claim_expires_at > now()`. The token is an
 *     OWNERSHIP ASSERTION and is validated on every write regardless of fields: you must
 *     hold the LIVE claim it names. A stale token is how a mid-flight worker DISCOVERS it
 *     lost (SPEC §6.6 — we cannot interrupt it, only refuse its late writes).
 *   • no token        → `(claim_id IS NULL OR claim_expires_at <= now())`. A live claim
 *     blocks the write; a dead one does not (an expired lease is not ownership).
 *
 * BEARER POLICY — DECIDED, do not relitigate (an earlier task pin; an earlier change accepted residual):
 * the claim token is a BEARER SECRET. A VALID token presented by a DIFFERENT resolved actor
 * IS authorized — the actor string is attribution, never the lock key (D2: binding exclusion
 * to a free-form varchar with no registry is a decorative lock; two workers sharing a name
 * would both "hold" it). Token secrecy is enforced where it belongs: no read surface
 * publishes it (mapTask, case 4b).
 *
 * The fence is a PREDICATE ON THE SAME SINGLE UPDATE (conditional mutation, never
 * check-then-update): zero rows updated ⇒ zero mutation, and the typed classification
 * happens on a follow-up read (fenceRejection). Returns an empty clause when fencing does
 * not apply, so the caller's SQL is byte-identical to today's whenever the feature is off —
 * the Lesson-025 "legacy == today" invariant.
 */
export function claimFenceClause(
  opts: { claimId?: string; force?: boolean },
  nextParamIndex: number,
): { clause: string; params: any[] } {
  if (!TASK_CLAIM_CONFIG.enabled || opts.force) return { clause: '', params: [] };
  if (opts.claimId) {
    return {
      clause: ` AND claim_id = $${nextParamIndex}::uuid AND claim_expires_at > now()`,
      params: [opts.claimId],
    };
  }
  return { clause: ' AND (claim_id IS NULL OR claim_expires_at <= now())', params: [] };
}
