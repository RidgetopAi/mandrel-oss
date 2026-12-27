import type { Pool } from 'pg';
import type { ArchiveRouteContext } from '../services/archiveUow.js';
import { archiveTaskOp, restoreTaskOp, type TaskArchiveResult } from '../services/taskArchive.js';
import { canonicalTaskType } from '../config/taskPriorityConfig.js';
import { db } from '../config/database.js';

import type { TaskAnnotateFields, TaskClassifyFields, UpdateTaskArgs, UpdateTaskResult } from './tasks/updateTypes.js';
export type { TaskAnnotateFields, TaskClassifyFields } from './tasks/updateTypes.js';
import { runTaskUpdate } from './tasks/updateWrite.js';
import { TASK_EMBED_COL, toVectorLiteral, embedTaskInline, punchStampIdentity } from './tasks/taskWriteSupport.js';

import { recordWriteWithoutSession } from '../utils/sessionObservability.js';
import { insertTaskRow } from '../services/taskCreateUow.js';
import type { TaskWriteUnit } from '../services/taskUpdateUow.js';
import type { CallContext } from '../identity/callContext.js';
import { persistDeclaredLimbsForRow } from '../services/declaredLimbsStore.js';
import { capSearchLimit } from '../utils/idResolver.js';
import { TASK_SEARCH_DEFAULT_LIMIT } from '../config/taskConfig.js';
import { logger } from '../utils/logger.js';

export type { TaskListOptions } from '../types/taskList.js';
import type { TaskListOptions } from '../types/taskList.js';
import { embeddingService } from '../services/embedding.js';
import { buildTaskEmbeddingTextFromRow } from '../services/embedding/taskEmbeddingText.js';
// SCOPE §3.3, folded into P5.5. Until now `validateAndNormalizeTags` was called ONLY from
// handlers/context.ts:302 and :1414 — `task_create`/`task_update` stored tags COMPLETELY
// RAW: unvalidated, un-normalized, unwarned. That is why the tranche: census
// found 60% of values out-of-enum. It WARNS AND STORES: the function's own contract says
// "NEVER throws, NEVER rejects, NEVER drops a tag" (utils/threadingTags.ts:137-138), and
// that is load-bearing here — this change rides inside a schema migration, and a validator
// that started REJECTING would be a breaking change for every customer in the worst
// possible packaging (SCOPE §8.6).
import { validateAndNormalizeTags } from '../utils/threadingTags.js';
// 98662108 — the write-time half of the tag-spelling collision check. Structural, carries
// no vocabulary, and warns without changing the tag. See services/tagSpellingWriteCheck.ts.
import { tagSpellingWriteWarnings } from '../services/tagSpellingWriteCheck.js';
// P5.5 / migration 093. The write path must tolerate a database that does not have the
// columns yet — but it must NOT silently swallow a value a caller explicitly supplied.
import {
  assertBlockedOnWritable,
  type TaskWaitingFields,
} from '../services/taskBlockedOnCapability.js';
// an earlier Task — the task record's own lifecycle. Three rules, three files, each one the
// SINGLE declaration of its rule so the twin write sites cannot drift the way completed_at's
// did:
//   · resolveTaskAuthor  — gap 3: created_by comes from the actor the write already carries.
//   · assertBlockerNamed — gap 2: a block with no named blocker is refused, not stored.
// Gap 1 (`closed_at`) appears nowhere in this file BY DESIGN: migration 098's trigger owns
// that column outright, so no write statement here names it and the fleet roll is
// order-independent by construction. See services/taskClosedAtCapability.ts.
import { resolveTaskAuthor } from '../services/taskAuthorStamp.js';
import { assertBlockerNamed } from '../services/taskBlockerRequired.js';
// THE PUNCH LIST LANE (migration 101). stage is a REAL column
// (source of truth over status; the DB trigger derives status from it) and `punch` lives
// at metadata.punch. assertPunchComplete is the gate: setting stage='ready' REQUIRES
// title + metadata.punch.doneWhen + metadata.punch.proofKind + a resolved project.
import { assertPunchComplete, assertWriteDoneWhenShape } from '../services/taskPunchCompleteness.js';
import {
    PUNCH_METADATA_KEY, PUNCH_RULES_CONFIG, assertPunchLoopStage, effectiveTargetStage, taskHasPunch,
    PunchEntryStageError,
    evaluateCreateEntry,
    type EntryRuleReport,
} from '../config/taskStageConfig.js';
import { stampAuthenticatedActor, assertEvidenceShape } from '../config/punchMergeRuleConfig.js';
import { applyTokenRoleToPunchWrite } from '../config/punchTokenRoleConfig.js';
import { ambientTokenRole } from '../services/effectiveProjectScope.js';
import { runBulkUpdate } from './tasks/bulkUpdateRun.js';
import type { BulkUpdateFields, BulkUpdateResult } from './tasks/bulkUpdateTypes.js';
import { runListTasks, runCountTasks } from './tasks/listTasks.js';
import { runTaskProgressSummary, type ProgressGroupBy, type TaskProgressSummary } from './tasks/progressSummary.js';
import { mapTask } from './tasks/mapTask.js';
import { projectExists, selectTaskById } from '../repos/tasksRepo.js';
import { selectTaskSearchRows } from '../repos/taskSearchRepo.js';

export type { Task } from '../types/task.js';
import type { Task } from '../types/task.js';

/**
 * Request shape for SEMANTIC TASK SEARCH (tranche B). Deliberately narrow:
 * it carries the filters smart_search's task source needs and nothing else. The rich board
 * filters (assignee, phase, status sets, pagination) belong to listTasks and are not
 * duplicated here — a second copy of that filter set is exactly the drift
 * buildDecisionFilterQuery/buildTaskFilter exist to prevent.
 */
export interface SearchTasksRequest {
    projectId: string;
    /** Free text. Empty or '*' means "not a semantic search" and returns no rows. */
    query: string;
    /** Page size. Defaults to TASK_SEARCH_DEFAULT_LIMIT; capped for ambiguous id prefixes. */
    limit?: number;
    /** SOFT-DELETE: archived tasks are EXCLUDED unless this is true. */
    includeArchived?: boolean;
}

class TasksHandler {
    constructor(private pool: Pool = db) {}

    async createTask(
        projectId: string,
        title: string,
        description?: string,
        type: string = 'general',
        priority: Task['priority'] = 'medium',
        assignedTo?: string,
        createdBy?: string,
        tags: string[] = [],
        dependencies: string[] = [],
        metadata: Record<string, any> = {},
        connectionId?: string,
        status?: Task['status'],
        actor?: string,
        /** P5.5 / migration 093. Omitted => the INSERT does not name the columns at all. */
        waiting: TaskWaitingFields = {},
        /** migration 101 / an earlier decision. Omitted => the INSERT does not name the column. */
        stage?: string,
        /** Shallow-merged into `metadata.punch` before the INSERT. See utils/punchMerge.ts. */
        punch?: Record<string, any>,
        /** The call's identity. With it the INSERT and its op_events row commit together; without it the pool INSERT runs, counted. */
        call?: CallContext
    ): Promise<Task> {
        // TYPE DRIFT: bugfix->bug, documentation->docs at the write edge.
        type = canonicalTaskType(type);
        // Validate project exists before creating task
        if (!(await projectExists(this.pool, projectId))) {
            throw new Error(`Cannot create task: Invalid project ID ${projectId}. Project does not exist.`);
        }

        // SCOPE §3.3 — WARN AND STORE, NEVER REJECT. Runs BEFORE the embedding text is
        // built and before the INSERT, so the tag a caller sees echoed back is exactly the
        // tag that was embedded and stored (the same ordering handlers/context.ts uses —
        // one choke point, not three copies of a normalization).
        const tagValidation = validateAndNormalizeTags(tags);
        tags = tagValidation.tags;
        if (tagValidation.warnings.length > 0) {
            logger.warn(`🏷️  task_create linking-grammar normalization: ${tagValidation.warnings.join(' ')}`);
        }

        // P5.5 — a caller who supplied blocked_on/due_at on a pre-093 database gets a TYPED
        // ERROR naming the migration, never a silent drop. Silently discarding a field the
        // caller explicitly set is the failure mode this whole probe exists to avoid, and
        // it is worse than the 500 it replaces because it succeeds.
        await assertBlockedOnWritable(this.pool, waiting, 'task_create');

        // GAP 2 — a block with no named blocker is not a block. No taskIds:
        // the row does not exist yet, so there is no stored value to fall back on and this
        // call must name one itself. Runs BEFORE the INSERT; nothing is written on refusal.
        // `dependencies` is the SECOND channel and the create path already has it in hand —
        // passing it is what lets a task be filed straight into `blocked` because another task
        // must land first, without being forced onto a `blocked_on` party that would be false.
        await assertBlockerNamed(this.pool, status, waiting, [], 'task_create', dependencies);

        // THE PUNCH LIST LANE (migration 101). On CREATE there is no
        // existing row, so the "merge" is done in JS against the metadata object this call
        // is about to insert — shallow-merge `punch` into `metadata.punch`, explicit nulls
        // dropped (there is nothing to delete FROM on a fresh row, so a null field is simply
        // omitted rather than written). Then the completeness gate: setting stage='ready'
        // REQUIRES title + doneWhen + proofKind + a resolved project. Runs BEFORE the INSERT
        // — nothing is written on refusal. projectId has already been validated to exist
        // above, so the project is always resolved by this point in createTask.
        // D6: a role-scoped API token's punch write is refused/stamped from
        // the credential BEFORE the shape check and the merge below. No-op for full/OAuth.
        ({ punch, metadata = {} } = applyTokenRoleToPunchWrite('task_create', ambientTokenRole(), { stage, punch, metadata }));
        // an earlier change: same credential/actor stamp as task_update, so a create cannot smuggle a forged `credential`.
        if (PUNCH_RULES_CONFIG.mode !== 'off') {
            punch = stampAuthenticatedActor(punch, ...punchStampIdentity(actor));
            if (metadata && typeof metadata === 'object' && metadata[PUNCH_METADATA_KEY]) {
                metadata = { ...metadata, [PUNCH_METADATA_KEY]: stampAuthenticatedActor(metadata[PUNCH_METADATA_KEY], ...punchStampIdentity(actor)) };
            }
        }
        let finalMetadata = metadata ?? {};
        if (punch) {
            const existingPunch = { ...(finalMetadata[PUNCH_METADATA_KEY] ?? {}) };
            for (const [k, v] of Object.entries(punch)) {
                if (v === null) delete existingPunch[k];
                else existingPunch[k] = v;
            }
            finalMetadata = { ...finalMetadata, [PUNCH_METADATA_KEY]: existingPunch };
        }
        // P2b: same build/verdict shape check as task_update, on the RESULTING punch (covers
        // both the `punch` arg and `metadata.punch`). Before the INSERT; nothing written on refusal.
        if (PUNCH_RULES_CONFIG.mode !== 'off') assertEvidenceShape('task_create', finalMetadata[PUNCH_METADATA_KEY]);
        assertPunchLoopStage('task_create', stage);
        // SIDE DOOR: a punch is born at an entry stage only. The stage the row
        // will land in is the explicit `stage`, else the one the `status` implies (the DB trigger
        // derives it). enforce refuses before anything is written; observe reports and applies.
        // A task with no punch is exempt, like every other stage rule.
        let entryRule: EntryRuleReport | undefined;
        if (PUNCH_RULES_CONFIG.mode !== 'off' && taskHasPunch(finalMetadata)) {
            const report = evaluateCreateEntry(effectiveTargetStage(stage, status, undefined));
            if (report) {
                if (PUNCH_RULES_CONFIG.mode === 'enforce') throw new PunchEntryStageError(report);
                entryRule = report;
                logger.warn(`punch entry rule (observe): task_create at ${report.to} is illegal; applied`);
            }
        }
        // ANY-STAGE doneWhen clause shape — same validator as the ready gate.
        assertWriteDoneWhenShape('task_create', finalMetadata[PUNCH_METADATA_KEY], undefined);
        assertPunchComplete('task_create', stage, title, finalMetadata, true);
        metadata = finalMetadata;

        // GAP 3 — created_by comes from the actor the write ALREADY carries.
        // It was being threaded into this function as `actor` and dropped one line before the
        // INSERT that has a column for it, which is why the field was null on 75% of open
        // tasks. An explicit `createdBy` still wins; nothing resolvable still writes NOTHING.
        // See services/taskAuthorStamp.ts for all four rules and why `anonymous` is refused.
        const authorStamp = resolveTaskAuthor(createdBy, actor);

        // TS005-1: Capture active session_id for task-session linking.
        // Connection-scoped: attach to THIS connection's session only (no global
        // fallback) so concurrent connections never cross-attribute tasks.
        const { SessionTracker } = await import('../services/session/SessionTracker.js');
        // Actor threaded (the auditor A) so actor mode resolves the caller's session on a RAM
        // miss (actor rows carry connection_id NULL); ignored in legacy/shadow.
        const sessionId = await SessionTracker.getActiveSession(connectionId, { actor });
        // Observability (Phase 5, F3): task_create writing with NO session attributed
        // (session_id NULL) — surface the attribution loss as a visible counter.
        if (!sessionId) recordWriteWithoutSession('task_create');

        // `status` is optional: when omitted, COALESCE falls back to 'todo' (the
        // same value as the column default) so callers who don't set it are
        // unaffected; when provided (e.g. seeding a task straight into
        // in_progress) it persists instead of being silently dropped.
        // EMBED-ON-WRITE (migration 088). Computed BEFORE the INSERT so the
        // vector lands in the same statement as the row — no second write, no window in
        // which the task exists un-embedded on the happy path. `status` is deliberately NOT
        // part of the embed text (it is spent in the ranking config's importance map
        // instead — see services/embedding/taskEmbeddingText.ts), which is also why the
        // COALESCE default above cannot affect the vector.
        //
        // DEGRADE + PERSIST + ALERT: embedTaskInline never throws. On an embedder failure
        // it alerts and returns null, the INSERT below still runs, and the row persists
        // with a NULL vector that the self-heal worker re-embeds. A task must ALWAYS
        // persist — losing a user's task because an embedder was down is not acceptable.
        const embedLiteral = await embedTaskInline(
            buildTaskEmbeddingTextFromRow({ type, priority, tags, title, description }),
            'create',
        );

        // P5.5: the two 093 columns are appended ONLY when the caller supplied one, so
        // a deployment that has not run the migration issues the IDENTICAL statement it
        // issued before P5.5 — the pre-093 hot path is not merely equivalent, it is the
        // same bytes. `assertBlockedOnWritable` above has already guaranteed that a
        // supplied field means the column exists.
        const extraCols: string[] = [];
        const extraVals: unknown[] = [];
        if (waiting.blockedOn !== undefined) { extraCols.push('blocked_on'); extraVals.push(waiting.blockedOn); }
        if (waiting.dueAt !== undefined) { extraCols.push('due_at'); extraVals.push(waiting.dueAt); }
        // migration 101: named ONLY when the caller supplied one. tasks_stage_status_sync
        // (BEFORE INSERT) derives `status` from it when present — see the migration for
        // the full rule.
        if (stage !== undefined) { extraCols.push('stage'); extraVals.push(stage); }
        const extraColSql = extraCols.length ? `, ${extraCols.join(', ')}` : '';
        const extraValSql = extraCols.map((_, i) => `, $${14 + i}`).join('');

        const insertedRow = await insertTaskRow(call, this.pool, sessionId, embedLiteral !== null, {
            embedColumn: TASK_EMBED_COL,
            extraColSql,
            extraValSql,
            params: [projectId, sessionId, title, description, type, priority, status, assignedTo, authorStamp, tags, dependencies, metadata, embedLiteral, ...extraVals],
        });

        // DECLARED LIMBS: materialise the limbs this task declares, from
        // the row as WRITTEN. A task IS a limb root, so it always declares at least
        // itself. Degrades on error — never fails the write; see declaredLimbs.ts.
        await persistDeclaredLimbsForRow('task', insertedRow, this.pool);

        // TS004-1: Update session activity after task creation
        if (sessionId) {
            await SessionTracker.updateSessionActivity(sessionId);
            // TS007-2: Record task creation for activity tracking
            SessionTracker.recordTaskCreated(sessionId);
        }

        // SCOPE §3.3: the warning rides back to the CALLER, not just to a server log.
        // A warning only an operator can see is a warning the author of the tag never
        // reads, and the author is the only person who can fix the tag.
        const created = this.mapTask(insertedRow);
        // 98662108 — SPELLING COLLISIONS RIDE THE SAME CHANNEL as the grammar warnings,
        // for the same reason: only the tag's author can fix the tag, and only if they
        // are told. Appended AFTER the grammar warnings because a malformed threading
        // value is a broken join and a colliding spelling is a split queue — the broken
        // thing is read first.
        const spellingWarnings = await tagSpellingWriteWarnings(tags, projectId, this.pool);
        const allTagWarnings = [...tagValidation.warnings, ...spellingWarnings];
        if (allTagWarnings.length > 0) created.tagWarnings = allTagWarnings;
        if (entryRule) created.entryRule = entryRule;
        return created;
    }

    async listTasks(
        projectId: string,
        assignedTo?: string,
        status?: string,
        type?: string,
        tags?: string[],
        priority?: string,
        phase?: string,
        statuses?: string[],
        limit?: number,
        offset?: number,
        includeArchived?: boolean,
        opts?: TaskListOptions
    ): Promise<Task[]> {
        const filter = { projectId, assignedTo, status, type, tags, priority, phase, statuses, includeArchived, opts };
        return runListTasks(this.pool, filter, { limit, offset });
    }

    /**
     * SEMANTIC TASK SEARCH — the reader for the vectors migration 088 baked
     * (tranche B: "turn the task source on").
     *
     * WHY IT DID NOT ALREADY EXIST. Tranche B built the whole WRITE half — the columns, the
     * inline embed on create/update, the embed text, the backfill registration — and 3,807
     * task rows carry vectors on prod with zero nulls. Nothing read them. `tasks` had exactly
     * one search surface, listTasks, which is a metadata FILTER (status/type/tags/assignee)
     * and does no similarity at all, so "find the task about expiring credentials" was
     * unanswerable however well the row was embedded.
     *
     * SHAPED AFTER decisionsHandler.searchDecisions ON PURPOSE — the two are read by the same
     * merge and must present the same score. Specifically, and each of these is load-bearing:
     *
     *  · THE ACTIVE COLUMN IS RESOLVED PER CALL, via activeEmbeddingColumn(). NOT the module's
     *    TASK_EMBED_COL, and never a hardcoded 'embedding'/'embedding_gemma'. The two columns
     *    are DIFFERENT WIDTHS (1536-d minilm vs 768-d gemma), so a stale name is not a
     *    slightly-wrong result — it is a dimension-mismatch error, or worse a query against a
     *    column holding nothing written since the fleet cutover, which returns EMPTY with no
     *    error and no alert. That is the exact defect an earlier decision was recorded about,
     *    and the reason embeddingConfig.ts memoizes nothing.
     *
     *  · TRIGRAM IS AN ADMISSION PREDICATE ON THE EMBEDDED PATH. The lexical
     *    word_similarity term appears only in the WHERE gate (at
     *    TASK_SEARCH_TRGM_ADMIT_FLOOR), so it decides whether a row is a CANDIDATE and never
     *    how high it ranks. A GREATEST(cosine, lexical) here would inflate task scores by
     *    pure token overlap on a scale no other source has — measured at up to +0.12 on
     *    decisions, and how 19 of 20 top-2 smart_search slots became decisions before
     *    an earlier task deleted it. Do not reintroduce it.
     *    THE ONE EXCEPTION, stated so this bullet and the code do not contradict each
     *    other: on the EMBEDDER-DOWN path there is no cosine to rank by, so scoreSelect
     *    falls back to word_similarity as the ordering signal for that request. That is a
     *    degraded answer beating an empty one, and it is confined to the fallback branch —
     *    it must never leak into the embedded path, where it would be defect D1 again.
     *
     *  · SOFT-DELETE IS ON BY DEFAULT. `archived_at IS NULL` unless includeArchived, the same
     *    predicate listTasks and searchDecisions apply. A search that
     *    resurrects archived rows is a soft-delete that does not delete.
     *
     *  · THE WHOLE-REQUEST EMBEDDER FALLBACK. If the embedder is down there is no cosine to
     *    rank on at all, so the request degrades to the lexical score for EVERY row rather
     *    than blending two scales per-row. Stated as a whole-request fallback, exactly as
     *    decisions do it.
     *
     * SECURITY: every caller value is a BOUND parameter. The only interpolated strings are
     * activeEmbeddingColumn() and the id/tag predicate's SQL, both trusted identifiers built
     * from config / the shared resolver — never user input.
     */
    async searchTasks(request: SearchTasksRequest): Promise<Task[]> {
        const query = (request.query ?? '').trim();
        // NOT A SEMANTIC SEARCH. An empty (or wildcard) query has no direction to search in,
        // and this method has no non-semantic mode — listTasks is the filter surface. Return
        // nothing rather than silently degrading to "every task in the project", which as a
        // smart_search source would flood the merge with unranked rows.
        if (!query || query === '*') return [];

        let queryEmbeddingLiteral: string | null = null;
        try {
            const queryEmbedding = await embeddingService.generateEmbedding({ text: query, role: 'query' });
            queryEmbeddingLiteral = toVectorLiteral(queryEmbedding.embedding);
        } catch (embedError) {
            // Degrade to pure text matching, loudly. Mirrors searchDecisions.
            logger.warn('⚠️  Failed to embed task search query — falling back to text matching', {
                metadata: { message: (embedError as Error)?.message }
            });
        }

        const client = await this.pool.connect();
        try {
            const rows = await selectTaskSearchRows(client, {
                projectId: request.projectId,
                query,
                queryEmbeddingLiteral,
                includeArchived: request.includeArchived,
                limit: capSearchLimit(query, request.limit ?? TASK_SEARCH_DEFAULT_LIMIT),
            });
            return rows.map(row => {
                const task = this.mapTask(row);
                // TWO NUMBERS, ONE FACT, AND THE RANKER GETS THE UNROUNDED ONE.
                // `cosineScore` is the raw [0,1] sort key the merge consumes; `similarity`
                // is the same value as a 0–100 percentage rounded for display, consistent
                // with decision_search and context_search. Both are the COSINE ALONE — the
                // id/tag boost is NOT in either; that rides `idTagHit`. (A displayed
                // relevance that can read 187% is not a relevance.)
                const s = parseFloat(row.search_score);
                const c = Number.isFinite(s) ? Math.max(0, Math.min(1, s)) : undefined;
                task.cosineScore = c;
                task.similarity = c === undefined ? undefined : Math.round(c * 100 * 10) / 10;
                task.idTagHit = row.id_tag_hit === true;
                return task;
            });
        } finally {
            client.release();
        }
    }

    /**
     * Count ALL tasks matching the SAME filter as `listTasks` (ignoring limit/offset).
     * This is the GRAND TOTAL the route reports as `total` — so a limited
     * / paginated response never silently under-reports how many tasks actually match.
     */
    async countTasks(
        projectId: string,
        assignedTo?: string,
        status?: string,
        type?: string,
        tags?: string[],
        priority?: string,
        phase?: string,
        statuses?: string[],
        includeArchived?: boolean,
        opts?: TaskListOptions
    ): Promise<number> {
        return runCountTasks(this.pool, { projectId, assignedTo, status, type, tags, priority, phase, statuses, includeArchived, opts });
    }

    /**
     * Update a task. CLAIM-FENCED since an earlier task (SPEC §6.5); fence WIDENED to every
     * field by an earlier task.
     *
     * TWO RULES, both enforced by the same WHERE predicate on the single UPDATE below:
     *   1. While a claim is LIVE, EVERY task_update mutation — content fields included —
     *      requires the matching `claimId` or the audited `force:true` override. The first
     *      build fenced only status/assignedTo, and that field list was the hole: a forged
     *      token touching only progress/metadata was accepted and persisted during someone
     *      else's live claim (verified live on the operator tenant, 2026-07-28).
     *   2. A supplied `claimId` is an OWNERSHIP ASSERTION and is validated on EVERY update
     *      regardless of fields touched — an invalid token is a typed rejection with ZERO
     *      mutation, never silently ignored (the second half of the same defect: on an
     *      unclaimed task a bogus token used to be dropped on the floor).
     *
     * The fence is a PREDICATE on the same single UPDATE (conditional mutation, the house
     * archiveTask CAS idiom), never a read-then-write: a SELECT-then-UPDATE fence would carry
     * the very TOCTOU window the claim exists to close. Zero rows updated ⇒ zero mutation
     * (no data, metadata, version, or timestamp change); the typed classification
     * (held / claim-mismatch / claim-expired / claim-lost) happens on a follow-up read.
     *
     * BEARER POLICY (pinned): the token is a bearer secret — a VALID token
     * presented by a DIFFERENT resolved actor IS authorized. See claimFenceClause.
     *
     * @param claimId  the token you hold. Presenting it (a) satisfies the fence, (b) IMPLICITLY
     *                 RENEWS the lease, and (c) CLEARS the claim when the write moves the task
     *                 to a terminal status (fenced completion, SPEC §6.6). A token that is no
     *                 longer live yields a typed claim-mismatch/claim-expired/claim-lost — the
     *                 only honest way a mid-flight worker learns it lost.
     * @param force    the audited human escape hatch: override a live claim deliberately.
     */
    async updateTaskStatus(
        taskId: string,
        status?: string,
        assignedTo?: string,
        metadata?: any,
        connectionId?: string,
        priority?: string,
        progress?: number,
        title?: string,
        description?: string,
        tags?: string[],
        actor?: string,
        claimId?: string,
        force?: boolean,
        /** P5.5 / migration 093. Omitted => the UPDATE does not name the columns at all. */
        waiting: TaskWaitingFields = {},
        /**
         * DEPENDENCIES, NOW EDITABLE. Resolved to full UUIDs by the route,
         * exactly as the create path resolves them. `undefined` => the column is not named in
         * the SET clause at all, so every call that predates this parameter is byte-identical.
         */
        dependencies?: string[],
        /**
         * an earlier Task. `notes` APPENDS a timestamped, actor-attributed entry to the
         * append-only log in `tasks.metadata.noteLog`; it never touches `description`.
         * Omitted => the metadata expression is byte-identical to what it was before.
         */
        annotate: TaskAnnotateFields = {},
        /**
         * Batch-5 lane K. `type` re-classifies the task. Omitted => the SET clause is
         * byte-identical to what it was before this parameter existed.
         */
        classify: TaskClassifyFields = {},
        /** migration 101 / an earlier decision. Omitted => the SET clause does not name it. */
        stage?: string,
        /** Shallow-merged into `metadata.punch`. See utils/punchMerge.ts. */
        punch?: Record<string, any>,
        /**
         * an earlier Task clause 11. True when `punch` above carries ONLY a `dependsOn` key
         * mirrored from the `dependencies` argument — i.e. this call named no other punch
         * field (not via `punch`, not via `metadata.punch`). Tells the gate below to drop the
         * mirror rather than synthesize a `metadata.punch` object on a row that has none. See
         * routes/tasks.routes.ts handleUpdate and utils/punchMerge.ts reconcilePunchDependsOn.
         */
        dependsOnMirrorOnly: boolean = false,
        /**
         * The call's identity and which op this is (task_update or cancel_task). With it the UPDATE and its
         * op_events row commit together; without it the UPDATE runs on a pool connection, counted.
         */
        unit?: TaskWriteUnit
    ): Promise<UpdateTaskResult> {
        const args: UpdateTaskArgs = {
            taskId, status, assignedTo, metadata, connectionId, priority, progress, title, description,
            tags, actor, claimId, force, waiting, dependencies, annotate, classify, stage, punch, dependsOnMirrorOnly,
        };
        return runTaskUpdate(this.pool, args, unit);
    }

    /**
     * Bulk update multiple tasks atomically
     * @param taskIds Array of task IDs to update
     * @param updates Partial task updates to apply
     * @returns Summary of update operation
     */
    /**
     * Bulk update. CLAIM-AWARE since an earlier task (SPEC §6.8).
     *
     * WHY THIS PATH MATTERS: `UPDATE tasks … WHERE id = ANY($1)` stomps N claims in ONE
     * statement. Leaving it unguarded is precisely how this fix would become the next
     * dispatch-claim.ts — a lock that holds on the surface everyone tested and leaks on the
     * one nobody did (fix the class, not the instance).
     *
     * Chosen shape (the spec's second option): add the claim predicate and REPORT the skipped
     * rows through the EXISTING `failed`/`errors` contract, so a live-claimed task is silently
     * neither updated nor lost — the caller is told exactly which ids were fenced. `force:
     * true` overrides, audited per-row.
     */
    async bulkUpdateTasks(
        taskIds: string[],
        updates: BulkUpdateFields,
        connectionId?: string,
        actor?: string,
        /** The call's identity. With it the writes and the one op_events row commit together; without it the pool write runs, counted. */
        call?: CallContext
    ): Promise<BulkUpdateResult> {
        return runBulkUpdate(this.pool, taskIds, updates, connectionId, actor, call);
    }

    /**
     * Get task progress summary with grouping options
     * @param projectId Project to analyze
     * @param groupBy Grouping option: 'phase', 'status', 'priority', 'type', 'assignedTo'
     * @returns Progress summary with counts and percentages
     */
    async getTaskProgressSummary(
        projectId: string,
        groupBy: ProgressGroupBy = 'phase',
        includeArchived: boolean = false
    ): Promise<TaskProgressSummary> {
        return runTaskProgressSummary(this.pool, projectId, groupBy, includeArchived);
    }

    /**
     * SOFT-DELETE / ARCHIVE a task. Sets archived_at = now(), SCOPED to
     * `projectId` (cannot archive another project's task). REVERSIBLE — the row is NOT
     * hard-deleted; it stays in the table and disappears only from the DEFAULT task_list
     * (which filters archived_at IS NULL). Idempotent. Distinct from the `cancelled`
     * STATUS, which is a lifecycle state the task keeps while still listed. `taskId` is a
     * full UUID (short-id resolution happens in the route before this is called).
     */
    /**
     * ONE task by id, project-scoped, ARCHIVED ROWS INCLUDED. The read the
     * mutation echoes (task_update / task_delete / task_restore / cancel_task) use to return
     * the whole record through the shared serializer instead of a hand-written receipt. It
     * deliberately does not filter `archived_at`: the caller already holds the id, and a
     * delete echo that could not read the row it just archived would be exactly the write-
     * only field this task exists to remove. Full `SELECT *`, so every absent-when-absent
     * key mapTask knows about is present here.
     */
    async getTaskById(taskId: string, projectId: string): Promise<Task | null> {
        const row = await selectTaskById(this.pool, taskId, projectId);
        return row === undefined ? null : this.mapTask(row);
    }

    async archiveTask(taskId: string, projectId: string, rawForce?: boolean, routeContext?: ArchiveRouteContext): Promise<TaskArchiveResult> {
        return archiveTaskOp(this.pool, taskId, projectId, rawForce, routeContext);
    }

    /**
     * RESTORE (un-archive) a task. Clears archived_at back to NULL,
     * project-scoped. Idempotent. Mirror of archiveTask.
     */
    async restoreTask(taskId: string, projectId: string, routeContext?: ArchiveRouteContext): Promise<TaskArchiveResult> {
        return restoreTaskOp(this.pool, taskId, projectId, routeContext);
    }

    private mapTask(row: any): Task {
        return mapTask(row);
    }
}

export type { TaskArchiveResult };

export const tasksHandler = new TasksHandler();
