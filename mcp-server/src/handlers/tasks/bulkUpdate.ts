/**
 * task_bulk_update, in three steps TasksHandler.bulkUpdateTasks drives. With a CallContext the
 * handler runs writeBulkUpdate inside a unit of work (services/taskUpdateUow.ts), which issues
 * BEGIN / COMMIT / ROLLBACK and appends the op_events row; every data statement lives in
 * repos/tasksRepo.ts.
 *
 *   prepareBulkUpdate  — token-role scoping, the pre-transaction gates and the stage / merge
 *                        rule reports. Runs BEFORE the transaction opens so a refusal costs no
 *                        rollback.
 *   writeBulkUpdate    — inside the transaction: existence and project checks, the SET clause,
 *                        the claim fence and the one UPDATE.
 *   finishBulkUpdate   — after the write has committed: declared limbs, the claim audit, session activity and
 *                        the result.
 *
 * This path NEVER calls the embedder: it holds row locks on up to N tasks, so a priority or
 * type change NULLs the active embedding column (the needs-reembed marker) instead.
 */
import type { Pool } from 'pg';
import type { Queryable } from '../../infra/db/unitOfWork.js';

import { opCall } from '../../services/callerOpCall.js';
import { canonicalTaskType } from '../../config/taskPriorityConfig.js';
import { metadataMergeSql, mergeMetadata } from '../../utils/metadataMerge.js';
import { punchStampIdentity, TASK_EMBED_COL } from './taskWriteSupport.js';
import { TASK_CLAIM_CONFIG } from '../../config/claimConfig.js';
import { assigneeAssignmentSql } from '../../config/assigneeStamp.js';
import { cap } from '../../config/fieldLimits.js';
import { persistDeclaredLimbsForRows } from '../../services/declaredLimbsStore.js';
import { effectiveForce, taskClaimService } from '../../services/taskClaim.js';
import { logger } from '../../utils/logger.js';
import { assertBlockedOnWritable, type TaskWaitingFields } from '../../services/taskBlockedOnCapability.js';
import { assertBlockerNamed } from '../../services/taskBlockerRequired.js';
import { assertWriteDoneWhenShape, missingPunchFields, PunchIncompleteError } from '../../services/taskPunchCompleteness.js';
import {
    PUNCH_METADATA_KEY, PUNCH_GATE_STAGE, PUNCH_RULES_CONFIG, assertPunchLoopStage, evaluateStageMove, effectiveTargetStage, taskHasPunch,
    PunchStageRuleError, type StageRuleReport,
} from '../../config/taskStageConfig.js';
import {
    PUNCH_MERGE_STAGE, PUNCH_EVIDENCE_STAGE, PUNCH_EVIDENCE_FROM_STAGE, assertEvidenceShape, evaluateMergeRule,
    evaluateEvidenceRule, stampAuthenticatedActor, evidenceHoldApplies,
    PunchMergeRuleError, type MergeRuleReport,
} from '../../config/punchMergeRuleConfig.js';
import { applyTokenRoleToPunchWrite } from '../../config/punchTokenRoleConfig.js';
import { ambientTokenRole } from '../../services/effectiveProjectScope.js';
import { punchMergeSql } from '../../utils/punchMerge.js';
import type { BulkPrepared, BulkUpdateFields, BulkUpdateResult, BulkWritten } from './bulkUpdateTypes.js';
import {
    bulkUpdateTasksReturning, findExistingTaskIds, findLiveClaimedTaskIds, findTaskIdsOutsideProject,
    readBulkGateRows, readBulkStageRows,
} from '../../repos/tasksRepo.js';

/** The metadata a bulk write leaves on one row (existing + the call's metadata/punch overlay). */
function rowResultingMetadata(existing: unknown, updates: { metadata?: any; punch?: any }): Record<string, any> {
    let m = mergeMetadata(existing as any, updates.metadata ?? {});
    if (updates.punch) m = { ...m, [PUNCH_METADATA_KEY]: mergeMetadata(m[PUNCH_METADATA_KEY], updates.punch) };
    return m;
}

export async function prepareBulkUpdate(
    pool: Pool,
    taskIds: string[],
    updates: BulkUpdateFields,
    actor?: string,
): Promise<BulkPrepared> {
    if (!taskIds || taskIds.length === 0) {
        throw new Error('No task IDs provided for bulk update');
    }

    // D6 : role-scoped token refusal + role stamp, FIRST — a credential's scope is judged before any other rule.
    {
        const scoped = applyTokenRoleToPunchWrite('task_bulk_update', ambientTokenRole(), {
            stage: updates.stage, punch: updates.punch, metadata: (updates as any).metadata,
        });
        updates = { ...updates, punch: scoped.punch };
        if (scoped.metadata !== undefined) (updates as any).metadata = scoped.metadata;
    }

    // THE TWIN SITE for both P5.5 gates, run BEFORE the transaction opens so a refusal
    // costs no rollback. REFUSE, DO NOT DROP: a `blockedOn` supplied against a pre-093
    // database fails with a typed error naming the migration rather than silently
    // discarding what the caller asked for across N rows at once.
    const bulkWaiting: TaskWaitingFields =
        updates.blockedOn !== undefined ? { blockedOn: updates.blockedOn } : {};
    await assertBlockedOnWritable(pool, bulkWaiting, 'task_bulk_update');
    // GAP 2  — the twin site. Rows that ALREADY carry a blocker satisfy the
    // rule; the error reports HOW MANY of the targeted rows do not, which on a bulk sweep
    // is the number the caller actually needs.
    await assertBlockerNamed(pool, updates.status, bulkWaiting, taskIds, 'task_bulk_update');

    // P2a STAGE RULES, BULK  — the twin of the single-row check. enforce
    // refuses the WHOLE call (this tool's atomic contract) naming every offending row;
    // observe applies and returns the per-row reports. Judged from each row's current stage.
    assertPunchLoopStage('task_bulk_update', updates.stage);
    const stageRules: Array<StageRuleReport & { taskId: string }> = [];
    const mergeRules: Array<MergeRuleReport & { taskId: string }> = [];
    // the build/verdict `actor` is the AUTHENTICATED actor, stamped before the
    // shape check and the rules read it (twin of the single-row path).
    if (PUNCH_RULES_CONFIG.mode !== 'off') {
        updates.punch = stampAuthenticatedActor(updates.punch, ...punchStampIdentity(actor));
    }
    // Judged per row by the stage each row will LAND in: the explicit `stage`, else the stage
    // a status CHANGE implies (a status-only bulk write is no back door).
    if ((updates.stage !== undefined || updates.status !== undefined || updates.punch !== undefined || updates.metadata !== undefined) && PUNCH_RULES_CONFIG.mode !== 'off') {
        const cur = await readBulkStageRows(pool, taskIds);
        for (const row of cur) {
            if (!taskHasPunch(rowResultingMetadata(row.metadata, updates))) continue;
            const target = effectiveTargetStage(updates.stage, updates.status, row.status);
            if (target === undefined) continue;
            const report = evaluateStageMove(row.stage, target);
            if (report) stageRules.push({ taskId: row.id, ...report });
        }
        if (stageRules.length > 0) {
            if (PUNCH_RULES_CONFIG.mode === 'enforce') {
                throw new PunchStageRuleError('task_bulk_update', stageRules.map((r) => ({ taskId: r.taskId, from: r.from, to: r.to })));
            }
            for (const r of stageRules) {
                logger.warn(`punch stage rule (observe): task ${r.taskId} ${r.from} -> ${r.to} is illegal; applied`);
            }
        }

        // P2b MERGE RULE / EVIDENCE RULE, BULK: shape check on the incoming punch,
        // then the rule per row against its resulting metadata.punch. enforce refuses the
        // whole call; observe applies and returns per-row mergeRules.
        assertEvidenceShape('task_bulk_update', updates.punch);
        for (const row of cur) {
            if (!taskHasPunch(rowResultingMetadata(row.metadata, updates))) continue;
            const target = effectiveTargetStage(updates.stage, updates.status, row.status);
            const judgesMerge = target === PUNCH_MERGE_STAGE && row.stage !== PUNCH_MERGE_STAGE;
            const judgesEvidence = (target === PUNCH_EVIDENCE_STAGE && row.stage === PUNCH_EVIDENCE_FROM_STAGE)
                || evidenceHoldApplies(row.stage, target); // re-judge writes to a row held at evidence
            if (!judgesMerge && !judgesEvidence) continue;
            let m = mergeMetadata(row.metadata, updates.metadata ?? {});
            if (updates.punch) m = { ...m, [PUNCH_METADATA_KEY]: mergeMetadata(m[PUNCH_METADATA_KEY], updates.punch) };
            const report = judgesMerge ? evaluateMergeRule(m[PUNCH_METADATA_KEY]) : evaluateEvidenceRule(m[PUNCH_METADATA_KEY]);
            if (report) mergeRules.push({ taskId: row.id, ...report });
        }
        if (mergeRules.length > 0) {
            if (PUNCH_RULES_CONFIG.mode === 'enforce') {
                throw new PunchMergeRuleError('task_bulk_update', mergeRules.map((r) => ({ taskId: r.taskId, failed: r.failed })), mergeRules[0].to);
            }
            for (const r of mergeRules) {
                logger.warn(`punch ${r.to === PUNCH_MERGE_STAGE ? 'merge' : 'evidence'} rule (observe): task ${r.taskId} -> ${r.to} failed ${r.failed.map((f) => f.check).join(', ')}; applied`);
            }
        }
    } else if (PUNCH_RULES_CONFIG.mode !== 'off') {
        assertEvidenceShape('task_bulk_update', updates.punch);
    }

    // THE PUNCH LIST LANE COMPLETENESS GATE, BULK (migration 101).
    // A sweep into stage='ready' refuses the WHOLE call if ANY targeted row would end up
    // incomplete — matching this tool's existing atomic-bulk contract (never a partial
    // apply). Evaluated per row against the MERGED state (existing metadata + this
    // call's shallow merges); bulk_update has no `title` param, so the existing title
    // always stands. Runs BEFORE the transaction opens, the twin-site pattern this file
    // already uses for the blockedOn gates above.
    // ANY-STAGE doneWhen clause shape , before the ready-only sweep.
    assertWriteDoneWhenShape('task_bulk_update', updates.punch, updates.metadata);
    if (updates.stage === PUNCH_GATE_STAGE) {
        const rows = await readBulkGateRows(pool, taskIds);
        const bulkMetadataOverlay: Record<string, any> = {};
        if (updates.metadata !== undefined) Object.assign(bulkMetadataOverlay, updates.metadata);
        const incomplete: { taskId: string; missing: string[] }[] = [];
        for (const row of rows) {
            let merged = mergeMetadata(row.metadata, bulkMetadataOverlay);
            if (updates.punch) {
                merged = { ...merged, [PUNCH_METADATA_KEY]: mergeMetadata(merged[PUNCH_METADATA_KEY], updates.punch) };
            }
            const missing = missingPunchFields(row.title, merged, true);
            if (missing.length > 0) incomplete.push({ taskId: row.id, missing });
        }
        if (incomplete.length > 0) throw new PunchIncompleteError('task_bulk_update', [], incomplete);
    }

    return { updates, stageRules, mergeRules };
}

export async function writeBulkUpdate(
    client: Queryable,
    taskIds: string[],
    updates: BulkUpdateFields,
    actor?: string,
): Promise<BulkWritten> {
    // First, validate all task IDs exist
    const existingTaskIds = await findExistingTaskIds(client, taskIds);
    const missingTaskIds = taskIds.filter(id => !existingTaskIds.includes(id));

    if (missingTaskIds.length > 0) {
        throw new Error(`Tasks not found: ${missingTaskIds.join(', ')}`);
    }

    // Optional: Validate project ownership if projectId is provided
    if (updates.projectId) {
        const wrongProjectTasks = await findTaskIdsOutsideProject(client, taskIds, updates.projectId);

        if (wrongProjectTasks.length > 0) {
            throw new Error(`Tasks belong to different project: ${wrongProjectTasks.join(', ')}`);
        }
    }

    // Build dynamic update query
    const updateClauses = ['updated_at = CURRENT_TIMESTAMP'];
    const params: any[] = [];
    let paramIndex = 1;

    if (updates.status !== undefined) {
        updateClauses.push(`status = $${paramIndex}`);
        params.push(updates.status);
        paramIndex++;

        // Handle status-specific timestamp updates
        if (updates.status === 'in_progress') {
            // Transition-only, same CASE as the single-row path .
            updateClauses.push("started_at = CASE WHEN status IS DISTINCT FROM 'in_progress' THEN CURRENT_TIMESTAMP ELSE started_at END");
        }
        // completed_at is OWNED BY THE TRIGGER (migration 099) — see the single-row
        // path above. A bulk re-assert of status:'completed' over a legacy NULL row
        // stamped it through this clause; the trigger is transition-only.
    }

    // `blocked_on` ON THE BULK PATH. OUTSIDE the status block on
    // purpose: naming a blocker is a legitimate edit on its own, without a status move
    // — that is how you correct a blocker that changed while the task stayed blocked.
    // `!== undefined` and not a truthiness test, so an explicit null CLEARS the field
    // rather than being silently ignored; the gate above has already refused the one
    // combination that must not reach here (clearing it while moving TO blocked).
    // No `closed_at` clause anywhere in this method — migration 098's trigger owns
    // that column, which is what keeps this statement pre-098-safe.
    if (updates.blockedOn !== undefined) {
        updateClauses.push(`blocked_on = $${paramIndex}`);
        params.push(updates.blockedOn);
        paramIndex++;
    }

    // migration 101: named ONLY when the caller supplied one.
    // tasks_stage_status_sync (BEFORE UPDATE) derives `status` PER ROW from it.
    if (updates.stage !== undefined) {
        updateClauses.push(`stage = $${paramIndex}`);
        params.push(updates.stage);
        paramIndex++;
    }

    // (twin of updateTaskStatus): landing in ready / merged releases the claim.
    // Live-claimed rows are fenced out of the WHERE below (unless force), so this only
    // ever clears a dead claim or a deliberately forced one.
    const bulkLanded = effectiveTargetStage(updates.stage, updates.status, undefined);
    if (TASK_CLAIM_CONFIG.enabled && bulkLanded !== undefined && TASK_CLAIM_CONFIG.releaseStages.includes(bulkLanded)) {
        updateClauses.push('claim_id = NULL', 'claim_actor = NULL', 'claim_expires_at = NULL');
    }

    // TRANSITION STAMP — THE TWIN SITE. Identical semantic to
    // updateTaskStatus above, through the SAME shared builder, so bulk cannot drift
    // from single the way the completed_at lifecycle did. It matters here for the same
    // reason it matters there: a bulk move to `completed` is a real way work finishes,
    // and it left no doer behind. The CASE is evaluated PER ROW by Postgres, so rows
    // that already have an assignee keep theirs and only the empty ones are stamped.
    const bulkAssignee = assigneeAssignmentSql(
        updates.status,
        updates.assignedTo,
        actor,
        cap('tasks.assigned_to'),
        paramIndex,
    );
    if (bulkAssignee.clause !== null) {
        updateClauses.push(bulkAssignee.clause);
        params.push(...bulkAssignee.params);
        paramIndex += bulkAssignee.params.length;
    }

    if (updates.priority !== undefined) {
        updateClauses.push(`priority = $${paramIndex}`);
        params.push(updates.priority);
        paramIndex++;
    }

    // RE-TYPE IN BULK  — THE TWIN SITE of the `type = $n` clause Lane K
    // added to the single task_update path. `type` was declared nowhere and written
    // nowhere here, so a task's KIND was write-once in bulk. The value is gated by the
    // SAME taskTypeEnum the single path uses, so the two cannot disagree about the set.
    // NOTE the coupling below: `type` feeds the embed text, so this clause and the
    // embedding-invalidation clause must be added together or not at all — see the
    // STALE-EMBEDDING block.
    if (updates.type !== undefined) {
        updateClauses.push(`type = $${paramIndex}`);
        params.push(canonicalTaskType(updates.type));
        paramIndex++;
    }

    // METADATA MERGE : route bulk metadata through the SAME
    // metadataMergeSql helper the single task_update path uses, instead of the old
    // wholesale `metadata = $n` REPLACE that silently DROPPED every sibling key not
    // in the incoming object. That REPLACE left the Lesson-011 "whole class"
    // incomplete after the single-path merge fix (f7a4f00) — bulk clobbered while
    // single merged. Now both share the shallow-merge semantics: set/overwrite
    // incoming keys, keep untouched keys, and an explicit `null` deletes a key.
    //
    // `notes` is folded into the SAME merge object so metadata + notes emit ONE
    // `metadata = ...` SET clause. Two separate `metadata = ...` assignments would
    // be a Postgres "multiple assignments to same column" error — a latent bug the
    // moment both were passed together (the route allows it). Notes still carries
    // its `lastUpdated` marker, and now merges (no longer clobbers sibling keys).
    const metadataMerge: Record<string, any> = {};
    if (updates.metadata !== undefined) {
        Object.assign(metadataMerge, updates.metadata);
    }
    if (updates.notes !== undefined) {
        metadataMerge.notes = updates.notes;
        metadataMerge.lastUpdated = new Date().toISOString();
    }
    let bulkMetadataExpr: string | null = null;
    if (Object.keys(metadataMerge).length > 0) {
        const merge = metadataMergeSql('metadata', paramIndex, metadataMerge);
        bulkMetadataExpr = merge.expr;
        params.push(...merge.params);
        paramIndex += merge.params.length;
    }
    // THE PUNCH LIST LANE, BULK (migration 101). Same nesting contract as the
    // single-row path: takes whatever metadata expression is already composed as its
    // base, so it cannot clobber the top-level merge above.
    if (updates.punch !== undefined) {
        const merge = punchMergeSql(bulkMetadataExpr ?? 'metadata', paramIndex, updates.punch);
        bulkMetadataExpr = merge.expr;
        params.push(...merge.params);
        paramIndex += merge.params.length;
    }
    if (bulkMetadataExpr !== null) {
        updateClauses.push(`metadata = ${bulkMetadataExpr}`);
    }

    // ── STALE-EMBEDDING INVALIDATION, NOT RE-EMBEDDING  ─────────
    // THIS PATH NEVER CALLS THE EMBEDDER. It runs inside the BEGIN/COMMIT opened at
    // the top of this method, so an inline embed would hold an open transaction (and
    // its row locks on up to N tasks) across N network round-trips to the embedder —
    // an embedder that is slow or hung would convert a bulk edit into a lock-holding
    // stall for every other writer. The single-task paths embed inline precisely
    // because they hold no transaction; this one cannot.
    //
    // Instead we NULL the active embedding column in the SAME statement as the edit.
    // NULL is the needs-reembed marker (services/reembedBackfill.ts needsReembedSql),
    // so the self-heal worker re-embeds these rows on its next sweep. Atomic with the
    // edit: there is no instant at which the new text and the old vector are both
    // committed.
    //
    // ONLY when an embed-relevant field changed. Of everything this method can write
    // (status / assignedTo / priority / type / metadata / notes) exactly TWO feed the
    // embed text: `priority` and `type`. status is deliberately not in the embed text
    // (it is spent in the ranking importance map), and assignee/metadata/notes never
    // were. Nulling on a status-only bulk edit would dump every touched row into the
    // heal set for no change in meaning — a self-inflicted re-embed storm on the most
    // common bulk op.
    //
    // `type` JOINED THIS SET IN THE SAME COMMIT THAT MADE IT WRITABLE ,
    // and that ordering is the whole point: a bulk re-type WITHOUT this line leaves
    // every re-typed row carrying the vector it was embedded with under its OLD type,
    // with nothing NULL for services/reembedBackfill.ts to notice — search degrades
    // silently and no instrument anywhere reports it. Asserted in BOTH directions by
    // src/tests/taskBulkUpdateType.contract.test.ts.
    const bulkInvalidatesEmbedding =
        updates.priority !== undefined || updates.type !== undefined;
    if (bulkInvalidatesEmbedding) {
        updateClauses.push(`${TASK_EMBED_COL} = NULL`);
    }

    // ── CLAIM FENCE ──────
    // A bulk write cannot hold N claims, so there is no claimId to present: the only
    // coherent rule is "a LIVE claim blocks the write; a dead one does not". Applies
    // to EVERY bulk mutation, not just ownership fields — the field-shaped hole was
    // the same here as on task_update (a metadata/priority bulk write walked straight
    // through a live claim). Live-claimed rows are SKIPPED and REPORTED through the
    // existing failed/errors contract. Empty clause (byte-identical to today's SQL)
    // whenever the flag is off or force:true was passed.
    updates = { ...updates, force: effectiveForce(updates.force, ambientTokenRole()) };
    const bulkFencing = TASK_CLAIM_CONFIG.enabled && !updates.force;
    // Capture the fenced ids BEFORE the write so they can be reported precisely (after
    // the update the claim state may have moved on).
    let fencedIds: string[] = [];
    if (bulkFencing) {
        fencedIds = await findLiveClaimedTaskIds(client, taskIds);
    }

    // Add task IDs as final parameter
    params.push(taskIds);

    // Execute bulk update
    const updateResult = await bulkUpdateTasksReturning(client, {
        setClauses: updateClauses, idsIndex: paramIndex, fenced: bulkFencing, params,
    });
    const updatedTaskIds = updateResult.rows.map(row => row.id);

    return { rows: updateResult.rows, updatedTaskIds, fencedIds, bulkFencing, force: updates.force };
}

export async function finishBulkUpdate(
    client: Pool,
    taskIds: string[],
    prepared: BulkPrepared,
    written: BulkWritten,
    connectionId?: string,
    actor?: string,
): Promise<BulkUpdateResult> {
    const { updates, stageRules, mergeRules } = prepared;
    const { updatedTaskIds, fencedIds } = written;
    // DECLARED LIMBS : re-derive for every row this write touched.
    // Bulk is a write path like any other — leaving it out would make the stored set
    // depend on WHICH endpoint edited the record, which is exactly the drift the
    // unconditional re-derivation removes. After COMMIT: the rows are durable, and a
    // derivation failure degrades to NOT-DERIVED instead of rolling back the user's
    // update — AND it is what makes the rollback-degradation
    // path safe, since this is the only write path holding an explicit transaction.
    // THE POSITION IS UNCHANGED BY : still after COMMIT, still degrading.
    //
    // BATCHED, NOT PER ROW : the serial loop that used to live here did
    // one resolver load + one UPDATE per row — 2N round trips hung off a call whose
    // whole design point is to be a single statement. Same rule, same composition, same
    // degradation; one resolver load and one UPDATE for the batch. Bounded by
    // TASK_BULK_MAX_IDS, which is why persistDeclaredLimbsForRows does not chunk.
    await persistDeclaredLimbsForRows('task', written.rows, client as any);

    // Audit: every id we refused, and (under force) every live claim we overrode.
    if (written.bulkFencing) {
        for (const id of fencedIds) {
            await taskClaimService.fenceRejection(id, undefined, client, 'task_bulk_update');
        }
    } else if (TASK_CLAIM_CONFIG.enabled && written.force) {
        for (const id of updatedTaskIds) {
            const pre = await taskClaimService.probe(id, client);
            await taskClaimService.recordForceOverride(id, 'task_bulk_update', actor, pre, client);
        }
    }

    // TS007-2: Record task updates for activity tracking (connection-scoped).
    // Actor threaded so actor mode resolves the caller's session on a RAM
    // miss; ignored in legacy/shadow.
    const { SessionTracker } = await import('../../services/session/SessionTracker.js');
    const sessionId = await SessionTracker.getActiveSession(connectionId, { actor });
    if (sessionId && updatedTaskIds.length > 0) {
        // LIVENESS: this line was MISSING,
        // and it was the only task write path missing it. createTask and
        // updateTaskStatus both end with this exact call; bulk resolved the session,
        // bumped the in-RAM counter below, and never advanced
        // `sessions.last_activity_at` — so the one write that can move fifty rows was
        // the one write that left no mark on the column every liveness consumer is
        // defined off (the Sessions UI, LIVE NOW, the dormant/close windows).
        // The SAME seam as the single path, deliberately: routing this through
        // SessionRepo.touchActivity directly would put a fourth spelling of one rule
        // in the tree. Guarded by src/tests/taskBulkUpdateSessionActivity.contract.test.ts.
        await SessionTracker.updateSessionActivity(sessionId);
        const isCompleted = updates.status === 'completed';
        // Record one update per task that was successfully updated
        for (let i = 0; i < updatedTaskIds.length; i++) {
            SessionTracker.recordTaskUpdated(sessionId, isCompleted);
        }
    }

    // Report fenced rows through the EXISTING failed/errors contract — a skipped row
    // must never look like a successful one (a silent skip here is the same class of
    // lie the whole claim exists to kill).
    const errors = fencedIds.length > 0
        ? [
            `${fencedIds.length} task(s) skipped: held by a live claim. ` +
            `Acquire the claim (${opCall('task_claim')}) or pass force:true to override. Ids: ${fencedIds.join(', ')}`
          ]
        : [];

    return {
        totalRequested: taskIds.length,
        successfullyUpdated: updatedTaskIds.length,
        failed: taskIds.length - updatedTaskIds.length,
        updatedTaskIds,
        ...(mergeRules.length > 0 ? { mergeRules: mergeRules.filter((r) => updatedTaskIds.includes(r.taskId)) } : {}),
        ...(stageRules.length > 0 ? { stageRules: stageRules.filter((r) => updatedTaskIds.includes(r.taskId)) } : {}),
        errors
    };
}
