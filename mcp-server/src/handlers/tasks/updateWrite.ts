/**
 * The two steps of task_update's write: `writeTaskUpdateRows` is the claim fence plus the single fenced
 * UPDATE (via repos/tasksRepo.ts) and nothing else, so it can run inside a unit of work next to the
 * op_events append; `finishTaskUpdate` is everything that must not hold the unit open — the re-embed
 * (a remote call), declared-limb re-derivation, claim audit and session activity — and runs after COMMIT.
 */
import type { Pool } from 'pg';
import type { Queryable } from '../../infra/db/unitOfWork.js';
import { runTaskUpdateUnit, recordTaskWriteWithoutCall, TASK_UPDATE_OP_ID, type TaskWriteUnit } from '../../services/taskUpdateUow.js';
import { runUpdateGates } from './updateGates.js';
import { buildUpdateSet } from './updateSetClause.js';
import { IdNotFoundError } from '../../utils/idResolver.js';
import { TASK_CLAIM_CONFIG } from '../../config/claimConfig.js';
import { effectiveForce, taskClaimService, type TaskProbe } from '../../services/taskClaim.js';
import { claimFenceClause } from '../../repos/taskClaimRepo.js';
import { effectiveTargetStage } from '../../config/taskStageConfig.js';
import { ambientTokenRole } from '../../services/effectiveProjectScope.js';
import { persistDeclaredLimbsForRow } from '../../services/declaredLimbsStore.js';
import { buildTaskEmbeddingTextFromRow } from '../../services/embedding/taskEmbeddingText.js';
import { updateTaskReturning, setTaskEmbedding } from '../../repos/tasksRepo.js';
import { TASK_EMBED_COL, embedTaskInline } from './taskWriteSupport.js';
import type { UpdateSet } from './updateSetClause.js';
import type { UpdateGateOutcome } from './updateGates.js';
import type { UpdateTaskArgs, UpdateTaskResult } from './updateTypes.js';


/** Column-level names of what a task_update names, in a fixed order. Names only — never a value. */
export function changedFieldNames(args: UpdateTaskArgs): string[] {
  const named: Array<[string, unknown]> = [
    ['status', args.status],
    ['stage', args.stage],
    ['assignedTo', args.assignedTo],
    ['priority', args.priority],
    ['progress', args.progress],
    ['type', args.classify.type],
    ['title', args.title],
    ['description', args.description],
    ['tags', args.tags],
    ['metadata', args.metadata],
    ['punch', args.punch],
    ['notes', args.annotate.notes],
    ['blockedOn', args.waiting.blockedOn],
    ['dueAt', args.waiting.dueAt],
    ['dependencies', args.dependencies],
  ];
  return named.filter(([, v]) => v !== undefined).map(([k]) => k);
}

/** What the UPDATE step hands the follow-up step. */
export interface TaskUpdateWritten {
    row: any;
    embedFieldChanged: boolean;
    forcePreImage: TaskProbe | null;
    holderWrite: boolean;
    clearsClaim: boolean;
    force: boolean | undefined;
    fencing: boolean;
}

/** The claim fence refused the guarded UPDATE. Internal: converted by {@link refuseFencedUpdate} once the unit has ended. */
export class TaskUpdateFenceRefused extends Error {
    constructor(readonly taskId: string, readonly presentedClaimId: string | undefined) {
        super(`claim fence refused the update of ${taskId}`);
    }
}

/** True when a field the task embed text reads was named by the call (see the re-embed comment below). */
export function taskEmbedFieldChanged(args: UpdateTaskArgs): boolean {
    return args.title !== undefined || args.description !== undefined ||
        args.tags !== undefined || args.priority !== undefined ||
        args.classify.type !== undefined;
}

/**
 * Turn a fence refusal into the typed claim error (writing its audit row) — or rethrow anything else. Called
 * AFTER the unit of work has rolled back, so the audit row survives the refusal.
 */
export async function refuseFencedUpdate(pool: Pool, error: unknown): Promise<never> {
    if (error instanceof TaskUpdateFenceRefused) {
        const fenced = await taskClaimService.fenceRejection(error.taskId, error.presentedClaimId, pool);
        throw fenced ?? new IdNotFoundError(error.taskId);
    }
    throw error;
}

/** `args` is the caller's; the SET clause comes from buildUpdateSet over the gate outcome. */
export async function writeTaskUpdateRows(
    client: Queryable,
    args: UpdateTaskArgs,
    set: UpdateSet,
    /** True when the caller will re-embed after COMMIT: the stored vector is nulled in this write, so a crash in between leaves the self-heal marker, never a vector for text that no longer exists. */
    nullStaleEmbedding: boolean,
): Promise<TaskUpdateWritten> {
    const { taskId, status, claimId, stage } = args;
    const { updates, params } = set;
    let { paramIndex } = set;
    let { force } = args;
    // ── CLAIM FENCE (SPEC §6.5) ──────
    // Applies to EVERY mutating update while the feature is enabled — deliberately
    // NOT gated on which fields are touched (the field list WAS the hole; see the
    // method doc). When the feature is off, `fence.clause` is empty and the SQL
    // below is byte-identical to the pre-claim statement — the Lesson-025
    // "legacy == today" invariant, held by construction, not by a parallel path.
    const fencing = TASK_CLAIM_CONFIG.enabled;
    // under enforce a role-scoped token's force:true is ignored (see effectiveForce).
    force = effectiveForce(force, ambientTokenRole());
    const holderWrite = fencing && !force && claimId !== undefined;
    // A fenced HOLDER write that moves the task to a terminal status CLEARS the claim
    // (fenced completion); otherwise it IMPLICITLY RENEWS the lease. Without the clear,
    // a finished task sits "held" until expiry and its zombie holder could still write.
    const clearsClaim =
        fencing && status !== undefined && TASK_CLAIM_CONFIG.clearingStatuses.includes(status);
    // a move to ready / merged (explicit, or implied by status) RELEASES the claim
    // whoever wrote it — the fence in the WHERE clause already decided this writer may
    // write at all, so a stale/expired claim must not outlive the move either.
    const releasedByStage = fencing && (() => {
        const landed = effectiveTargetStage(stage, status, undefined);
        return landed !== undefined && TASK_CLAIM_CONFIG.releaseStages.includes(landed);
    })();
    if ((clearsClaim && (holderWrite || force)) || releasedByStage) {
        updates.push('claim_id = NULL', 'claim_actor = NULL', 'claim_expires_at = NULL');
    } else if (holderWrite) {
        updates.push(
            `claim_expires_at = now() + ($${paramIndex}::int || ' seconds')::interval`
        );
        params.push(TASK_CLAIM_CONFIG.defaultLeaseSeconds);
        paramIndex++;
    }

    // PRE-IMAGE for the force-override audit: read the claim being overridden BEFORE
    // the write erases it (a post-image read would record "nothing was overridden").
    const forcePreImage =
        fencing && force ? await taskClaimService.probe(taskId, client as any) : null;

    params.push(taskId);
    const taskIdIndex = paramIndex;
    paramIndex++;
    const fence = fencing
        ? claimFenceClause({ claimId, force }, paramIndex)
        : { clause: '', params: [] as any[] };
    params.push(...fence.params);
    // EXISTENCE ENFORCEMENT: the id resolver short-circuits a full
    // UUID WITHOUT a DB round-trip, so a syntactically-valid but NON-EXISTENT UUID
    // reached here and the bare UPDATE matched 0 rows SILENTLY — yet the route still
    // reported `action:updated, ok:true` (phantom success). RETURNING id + a rowCount
    // check makes the write honest: 0 rows affected → the task doesn't exist → throw
    // IdNotFoundError so the route surfaces an actionable not-found (never a lie).
    // Matches the established pattern decision_update already uses (RETURNING + guard).
    const updateResult = await updateTaskReturning(client, {
        setClauses: updates, taskIdIndex, fenceClause: fence.clause, params,
    });
    if (updateResult.rowCount === 0) {
        // Two reasons the guarded write can match nothing: the task does not exist
        // (today's contract — IdNotFoundError) or the CLAIM FENCE refused it. Probe to
        // tell them apart so the caller never gets "not found" for a task that plainly
        // exists and is simply held by someone else.
        // The classification (and its audit row) is made by the caller AFTER this unit has ended: an audit row
        // written inside a rolled-back unit would vanish with it.
        if (fence.clause) throw new TaskUpdateFenceRefused(taskId, force ? undefined : claimId);
        throw new IdNotFoundError(taskId);
    }
    const embedFieldChanged = taskEmbedFieldChanged(args);
    if (nullStaleEmbedding && embedFieldChanged) {
        await setTaskEmbedding(client, TASK_EMBED_COL, null, updateResult.rows[0].id);
    }
    return { row: updateResult.rows[0], embedFieldChanged, forcePreImage, holderWrite, clearsClaim, force, fencing };
}


/**
 * The follow-up of task_update, run after the UPDATE has committed (or, with no CallContext, after it ran):
 * the re-embed, declared-limb re-derivation, claim audit and session activity. `q` is the process pool, never a
 * unit's connection.
 */
export async function finishTaskUpdate(
    q: Pool,
    args: UpdateTaskArgs,
    gated: UpdateGateOutcome,
    written: TaskUpdateWritten,
): Promise<UpdateTaskResult> {
    const { taskId, status, description, actor, claimId, connectionId } = args;
    const { tagWarnings, stageRule, mergeRule } = gated;
    const { forcePreImage, holderWrite, clearsClaim, force, fencing } = written;

    // ── RE-EMBED ON WRITE ──────────────────────────────────────
    // Only when a field the embed text actually READS changed. The embed text is
    // type/priority/tags/title/description (services/embedding/taskEmbeddingText.ts),
    // and since batch-5 lane K made `type` editable here, the trigger set is all
    // FIVE of them. (This comment read "`type` is not editable through this path, so
    // the trigger set is exactly these four" — true when it was written, and adding
    // the write path without adding the trigger would have left every re-typed task
    // retrievable forever under its OLD type with nothing NULL for the self-heal
    // worker to notice.) A pure status / progress / metadata / assignee edit leaves
    // the vector correct, and re-embedding it would spend an embedder call to
    // produce the identical vector.
    //
    // Built from the POST-IMAGE (updateResult.rows[0]), not from the arguments: a
    // partial update supplies only the changed field, so the arguments alone cannot
    // reconstruct the row's full text.
    //
    // ON FAILURE WE NULL THE COLUMN — deliberately unlike the decision/context UPDATE
    // sites, which RETAIN the prior vector. Here the prior vector describes text that
    // no longer exists: keeping it would leave the row confidently retrievable under
    // its OLD title forever, with nothing NULL for the self-heal worker to notice.
    // NULL is the needs-reembed marker, so nulling makes the staleness self-correcting
    // (worst case a 15-minute window where the task is lexically searchable only).
    if (written.embedFieldChanged) {
        const updatedRow = written.row;
        const reembedLiteral = await embedTaskInline(
            buildTaskEmbeddingTextFromRow(updatedRow),
            'update',
            updatedRow.id,
        );
        await setTaskEmbedding(q, TASK_EMBED_COL, reembedLiteral, updatedRow.id);
    }

    // DECLARED LIMBS: RE-DERIVE unconditionally from the UPDATED row.
    // `task_update` can edit title, description AND tags — every source the derivation
    // reads — so a stored set that is not re-derived here silently drifts from the tags
    // it came from. Unconditional rather than gated on which fields were touched: the
    // gate would be an enumeration of columns, and that enumeration is what rots.
    await persistDeclaredLimbsForRow('task', written.row, q as any);

    // Audit the claim-lifecycle side effects of this ordinary write (best-effort
    // observability; the write itself has already committed).
    if (fencing && force && forcePreImage) {
        await taskClaimService.recordForceOverride(taskId, 'task_update', actor, forcePreImage, q);
    } else if (holderWrite) {
        await taskClaimService.recordHolderWrite(taskId, claimId!, clearsClaim, 'task_update', q);
    }

    // TS004-1: Update session activity after task update (connection-scoped).
    // Actor threaded so actor mode resolves the caller's session on a RAM
    // miss; ignored in legacy/shadow.
    const { SessionTracker } = await import('../../services/session/SessionTracker.js');
    const sessionId = await SessionTracker.getActiveSession(connectionId, { actor });
    if (sessionId) {
        await SessionTracker.updateSessionActivity(sessionId);
        // TS007-2: Record task update for activity tracking
        const isCompleted = status === 'completed';
        SessionTracker.recordTaskUpdated(sessionId, isCompleted);
    }

    // SCOPE §3.3: hand the tag warnings back to the caller. Returning a value where
    // this used to return void is deliberate — a warning that exists only in a server
    // log is read by an operator, and the operator is not the person who wrote the
    // tag. Callers that ignore the return keep working unchanged.
    // Whether a superseded description was PRESERVED, so the route can say so at
    // the moment of need — the point of the affordance is lost if the caller who
    // just replaced a spec is not told where the old one went.
    return { tagWarnings, descriptionPreserved: description !== undefined, ...(stageRule ? { stageRule } : {}), ...(mergeRule ? { mergeRule } : {}) };
}

/**
 * task_update / cancel_task end to end. Gates run first, on the pool; then the UPDATE — inside a unit of work with
 * its op_events row when the call carries a CallContext (`unit`), on a pool connection otherwise (counted) — and
 * the follow-up after it has committed.
 */
export async function runTaskUpdate(pool: Pool, args: UpdateTaskArgs, unit?: TaskWriteUnit): Promise<UpdateTaskResult> {
    const gated = await runUpdateGates(pool, args);
    const set = buildUpdateSet({ ...args, tags: gated.tags, metadata: gated.metadata, punch: gated.punch });
    let written: TaskUpdateWritten;
    try {
        if (unit) {
            // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
            const { SessionTracker } = await import('../../services/session/SessionTracker.js');
            const sessionId = await SessionTracker.getActiveSession(args.connectionId, { actor: args.actor });
            const holder: { w?: TaskUpdateWritten } = {};
            await runTaskUpdateUnit(unit, pool, sessionId, changedFieldNames(args), async (q) => {
                holder.w = await writeTaskUpdateRows(q, args, set, true);
                return holder.w.row;
            });
            written = holder.w!;
        } else {
            recordTaskWriteWithoutCall(TASK_UPDATE_OP_ID);
            const client = await pool.connect();
            try {
                written = await writeTaskUpdateRows(client, args, set, false);
            } finally {
                client.release();
            }
        }
    } catch (error) {
        return refuseFencedUpdate(pool, error);
    }
    return finishTaskUpdate(pool, args, gated, written);
}
