/**
 * The pre-write gates of task_update, in their original order, run BEFORE anything is written
 * (a refusal leaves the row untouched). Moved out of TasksHandler.updateTaskStatus unchanged;
 * the one read they make goes through repos/tasksRepo.ts.
 */
import type { Pool } from 'pg';
import { mergeMetadata } from '../../utils/metadataMerge.js';
import { logger } from '../../utils/logger.js';
import { validateAndNormalizeTags } from '../../utils/threadingTags.js';
import { tagSpellingWriteWarningsForTask } from '../../services/tagSpellingWriteCheck.js';
import { assertBlockedOnWritable } from '../../services/taskBlockedOnCapability.js';
import { assertBlockerNamed } from '../../services/taskBlockerRequired.js';
import { assertPunchComplete, assertWriteDoneWhenShape } from '../../services/taskPunchCompleteness.js';
import {
    PUNCH_METADATA_KEY, PUNCH_GATE_STAGE, PUNCH_RULES_CONFIG, assertPunchLoopStage, evaluateStageMove, effectiveTargetStage, taskHasPunch,
    PunchStageRuleError, type StageRuleReport,
} from '../../config/taskStageConfig.js';
import { applyTokenRoleToPunchWrite } from '../../config/punchTokenRoleConfig.js';
import { ambientTokenRole } from '../../services/effectiveProjectScope.js';
import {
    PUNCH_MERGE_STAGE, PUNCH_EVIDENCE_STAGE, PUNCH_EVIDENCE_FROM_STAGE, assertEvidenceShape, evaluateMergeRule,
    evaluateEvidenceRule, stampAuthenticatedActor, evidenceHoldApplies,
    PunchMergeRuleError, type MergeRuleReport,
} from '../../config/punchMergeRuleConfig.js';
import { readTaskGateRow } from '../../repos/tasksRepo.js';
import { punchStampIdentity } from './taskWriteSupport.js';
import type { UpdateTaskArgs } from './updateTypes.js';

/** What the gates hand to the write step: the normalized/stamped inputs and the observe-mode reports. */
export interface UpdateGateOutcome {
    tags: string[] | undefined;
    metadata: any;
    punch: Record<string, any> | undefined;
    tagWarnings: string[];
    stageRule?: StageRuleReport;
    mergeRule?: MergeRuleReport;
}

export async function runUpdateGates(pool: Pool, args: UpdateTaskArgs): Promise<UpdateGateOutcome> {
    const { taskId, status, actor, waiting, dependencies, stage, title, dependsOnMirrorOnly } = args;
    let { tags, metadata, punch } = args;
    // SCOPE §3.3 — WARN AND STORE, NEVER REJECT, on the UPDATE path too. `task_update`
    // REPLACES the tag set, so a re-tag is exactly as able to break a thread with a
    // malformed join key as a create is; guarding only the create surface would fix the
    // reported half of the class and leave the other half open (CLASSES.md C5: if you
    // fixed one path, show the others).
    const tagWarnings: string[] = [];
    if (tags !== undefined) {
        const v = validateAndNormalizeTags(tags);
        tags = v.tags;
        tagWarnings.push(...v.warnings);
        if (v.warnings.length > 0) {
            logger.warn(`🏷️  task_update linking-grammar normalization: ${v.warnings.join(' ')}`);
        }
        // the UPDATE path too. task_update REPLACES the tag set, so a re-tag
        // introduces a colliding spelling exactly as readily as a create does; warning
        // only on create would fix the reported half and leave the other open
        // (CLASSES.md C5 — if you fixed one path, show the others).
        tagWarnings.push(...(await tagSpellingWriteWarningsForTask(tags, taskId, pool)));
    }

    // P5.5 — refuse rather than silently drop, BEFORE anything is written. See
    // assertBlockedOnWritable for why this refuses while the tag path above warns.
    await assertBlockedOnWritable(pool, waiting, 'task_update');

    // GAP 2. A blocker ALREADY on this row satisfies the rule — re-saving
    // an already-justified blocked task must not demand the justification again. Runs
    // BEFORE the UPDATE; nothing is written on refusal.
    await assertBlockerNamed(pool, status, waiting, [taskId], 'task_update', dependencies);

    // THE PUNCH LIST LANE COMPLETENESS GATE (migration 101). Evaluated
    // against the MERGED state (existing row + this call's shallow merges), never against
    // only the fields this call happens to name — a caller finishing an earlier `draft`
    // with `{ stage: 'ready' }` alone must succeed off the punch fields a prior call
    // already stored. Runs BEFORE the UPDATE; nothing is written on refusal.
    // Non-transactional (a SELECT, then a separate UPDATE), same class of check-then-write
    // `assertBlockerNamed` already accepts for this table (see its F6 note) — a guard
    // against the ordinary mistake, not a serializable invariant.
    //
    // KEYED ON THE MERGED ROW'S STAGE, NOT THE CALL'S OWN `stage` ARGUMENT
    // (clause 10). A call that omits `stage` on a row ALREADY at `ready` can still leave
    // `doneWhen` malformed via `metadata`/`punch` alone — checking only `stage === 'ready'`
    // left that write ungated. The SELECT runs whenever this call could plausibly change
    // the resulting stage/title/metadata (or needs the existing row to resolve the
    // dependsOn-mirror-only question below); the gate itself still fires only when the
    // MERGED stage (`stage ?? existingRow.stage`) is the gated value.
    // P2c: the per-instance switch — refused in EVERY rules mode, before anything is written.
    assertPunchLoopStage('task_update', stage);
    let stageRule: StageRuleReport | undefined;
    let mergeRule: MergeRuleReport | undefined;
    // D6: role-scoped API token — refuse the other side's writes and STAMP
    // build.role / verdict.role from the credential, before the shape check and the merge
    // rule read them. No-op for full tokens / OAuth / static / in-process callers.
    ({ punch, metadata } = applyTokenRoleToPunchWrite('task_update', ambientTokenRole(), { stage, punch, metadata }));
    // build.actor / verdict.actor are the AUTHENTICATED actor that wrote them, not a
    // payload claim — the merge rule compares actors, so it must not read a self-declared one.
    if (PUNCH_RULES_CONFIG.mode !== 'off') {
        punch = stampAuthenticatedActor(punch, ...punchStampIdentity(actor));
        if (metadata && typeof metadata === 'object' && metadata[PUNCH_METADATA_KEY]) {
            metadata = { ...metadata, [PUNCH_METADATA_KEY]: stampAuthenticatedActor(metadata[PUNCH_METADATA_KEY], ...punchStampIdentity(actor)) };
        }
    }
    // P2b: a malformed build/verdict is refused on write in EVERY rules mode but off.
    if (PUNCH_RULES_CONFIG.mode !== 'off') assertEvidenceShape('task_update', punch);
    // ANY-STAGE doneWhen clause shape: a bad clause is refused when it is
    // WRITTEN (via `punch` or `metadata.punch`), not when a later move to ready trips on it.
    assertWriteDoneWhenShape('task_update', punch, metadata);
    const needsExistingRowForGate =
        stage !== undefined ||
        status !== undefined ||
        title !== undefined ||
        metadata !== undefined ||
        punch !== undefined ||
        dependsOnMirrorOnly;
    if (needsExistingRowForGate) {
        const existingRow = await readTaskGateRow(pool, taskId);
        if (existingRow) {
            // CLAUSE 11: `punch.dependsOn` mirrored purely from a `dependencies` argument
            // (this call named no OTHER punch field, via `punch` or `metadata.punch`) must
            // not synthesize a `metadata.punch` object on a row that has none — mirror it
            // only when the row ALREADY carries a punch. See utils/punchMerge.ts
            // reconcilePunchDependsOn for the create-path half of this same rule.
            if (dependsOnMirrorOnly && !(existingRow.metadata && existingRow.metadata[PUNCH_METADATA_KEY])) {
                punch = undefined;
            }
            // the stage this write LANDS the row in — the explicit `stage`, else the
            // stage a status CHANGE implies (the DB trigger derives it). A status-only write
            // is judged by the same rules as the stage it will produce.
            // a task that will carry no punch is exempt from the stage/evidence/merge
            // rules (the claim fence is separate and still applies). One helper decides.
            let resultingMeta = mergeMetadata(existingRow.metadata, metadata);
            if (punch) {
                resultingMeta = { ...resultingMeta, [PUNCH_METADATA_KEY]: mergeMetadata(resultingMeta[PUNCH_METADATA_KEY], punch) };
            }
            const ruleExempt = !taskHasPunch(resultingMeta);
            const targetStage = ruleExempt ? undefined : effectiveTargetStage(stage, status, existingRow.status);
            // P2a STAGE RULES: judged from the row's CURRENT stage, before
            // anything is written. enforce refuses here; observe carries the report out.
            if (targetStage !== undefined && PUNCH_RULES_CONFIG.mode !== 'off') {
                const report = evaluateStageMove(existingRow.stage, targetStage);
                if (report) {
                    if (PUNCH_RULES_CONFIG.mode === 'enforce') {
                        throw new PunchStageRuleError('task_update', [{ taskId, from: report.from, to: report.to }]);
                    }
                    stageRule = report;
                    logger.warn(`punch stage rule (observe): task ${taskId} ${report.from} -> ${report.to} is illegal; applied`);
                }
            }
            // P2b MERGE RULE / EVIDENCE RULE: judged on the RESULTING metadata.punch
            // of a move INTO merged (or verifying -> evidence).
            const judgesMerge = targetStage === PUNCH_MERGE_STAGE && existingRow.stage !== PUNCH_MERGE_STAGE;
            // a row already AT evidence that stays there is re-judged on EVERY write
            // (verdict deleted / flipped to FAIL / re-sha'd is refused). Only writes carrying punch/metadata
            // can change the evidence, so a priority-only write on a legacy row is not held hostage.
            const judgesEvidence = (targetStage === PUNCH_EVIDENCE_STAGE && existingRow.stage === PUNCH_EVIDENCE_FROM_STAGE)
                || (!ruleExempt && (punch !== undefined || metadata !== undefined) && evidenceHoldApplies(existingRow.stage, targetStage));
            if ((judgesMerge || judgesEvidence) && PUNCH_RULES_CONFIG.mode !== 'off') {
                let mergedForRule = mergeMetadata(existingRow.metadata, metadata);
                if (punch) {
                    mergedForRule = {
                        ...mergedForRule,
                        [PUNCH_METADATA_KEY]: mergeMetadata(mergedForRule[PUNCH_METADATA_KEY], punch),
                    };
                }
                const report = judgesMerge
                    ? evaluateMergeRule(mergedForRule[PUNCH_METADATA_KEY])
                    : evaluateEvidenceRule(mergedForRule[PUNCH_METADATA_KEY]);
                if (report) {
                    if (PUNCH_RULES_CONFIG.mode === 'enforce') {
                        throw new PunchMergeRuleError('task_update', [{ taskId, failed: report.failed }], report.to);
                    }
                    mergeRule = report;
                    logger.warn(`punch ${report.to === PUNCH_MERGE_STAGE ? 'merge' : 'evidence'} rule (observe): task ${taskId} -> ${report.to} failed ${report.failed.map((f) => f.check).join(', ')}; applied`);
                }
            }
            const resultingStage = stage !== undefined ? stage : existingRow.stage;
            if (resultingStage === PUNCH_GATE_STAGE) {
                const resultingTitle = title !== undefined ? title : existingRow.title;
                let mergedMetadata = mergeMetadata(existingRow.metadata, metadata);
                if (punch) {
                    mergedMetadata = {
                        ...mergedMetadata,
                        [PUNCH_METADATA_KEY]: mergeMetadata(mergedMetadata[PUNCH_METADATA_KEY], punch),
                    };
                }
                assertPunchComplete('task_update', resultingStage, resultingTitle, mergedMetadata, true);
            }
        }
    }
    return { tags, metadata, punch, tagWarnings, stageRule, mergeRule };
}
