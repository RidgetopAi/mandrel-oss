/**
 * The SET-clause builder of task_update: turns the (already gated) arguments into the column
 * assignments and their bind parameters. Pure — it issues no statement. Moved out of
 * TasksHandler.updateTaskStatus unchanged.
 */
import { metadataMergeSql } from '../../utils/metadataMerge.js';
import { appendJsonbLogSql } from '../../utils/taskNoteLog.js';
import { TASK_NOTES_CONFIG, TASK_NOTE_LOG_KEY, TASK_DESCRIPTION_HISTORY_KEY } from '../../config/taskNotes.js';
import { canonicalTaskType } from '../../config/taskPriorityConfig.js';
import { assigneeAssignmentSql } from '../../config/assigneeStamp.js';
import { cap } from '../../config/fieldLimits.js';
import { punchMergeSql } from '../../utils/punchMerge.js';
import type { UpdateTaskArgs } from './updateTypes.js';

export interface UpdateSet {
    updates: string[];
    params: any[];
    paramIndex: number;
}

/** `args.tags` / `args.metadata` / `args.punch` must be the gate outcome's, not the raw call's. */
export function buildUpdateSet(args: UpdateTaskArgs): UpdateSet {
    const { status, assignedTo, actor, priority, classify, progress, title, description, tags, waiting, dependencies, stage, metadata, punch, annotate } = args;
    const updates = ['updated_at = CURRENT_TIMESTAMP'];
    const params: any[] = [];
    let paramIndex = 1;

    if (status !== undefined) {
        updates.push(`status = $${paramIndex}`);
        params.push(status);
        paramIndex++;
        // started_at stamps on the TRANSITION INTO in_progress only (mirrors
        // completed_at). In an UPDATE's SET list `status` is the row's PREVIOUS value, so
        // the CASE reads it atomically — a re-save of an in_progress row keeps its stamp.
        // Twin site: bulkUpdateTasks below — change both or neither.
        if (status === 'in_progress') updates.push(`started_at = CASE WHEN status IS DISTINCT FROM 'in_progress' THEN CURRENT_TIMESTAMP ELSE started_at END`);
        // completed_at is OWNED BY THE TRIGGER (migration 099): it stamps on the
        // transition INTO completed and clears on the transition OUT, and does nothing
        // on a re-assert. An app-side COALESCE here fabricated a date on any supplied
        // status:'completed' — measured against a legacy NULL row, 2026-09-08.
    }

    // TRANSITION STAMP (Phase 2) — the whole `assigned_to` decision for
    // this UPDATE, made in ONE place shared with the Command backend. Was a bare
    // `assigned_to = $n` guarded by `assignedTo !== undefined`, which is why a task
    // that reached `completed` without ever being CLAIMED lost its doer (364 such rows
    // on prod). See config/assigneeStamp.ts for the rule and its four constraints.
    // Same call in bulkUpdateTasks below — the twin site; change both or neither.
    const assignee = assigneeAssignmentSql(
        status,
        assignedTo,
        actor,
        cap('tasks.assigned_to'),
        paramIndex,
    );
    if (assignee.clause !== null) {
        updates.push(assignee.clause);
        params.push(...assignee.params);
        paramIndex += assignee.params.length;
    }
    // A4: priority + progress are REAL columns on `tasks`; previously the route
    // forwarded only status/assignedTo/metadata so these were accepted by zod
    // then silently dropped (task_update returned success but wrote nothing).
    if (priority !== undefined) {
        updates.push(`priority = $${paramIndex}`);
        params.push(priority);
        paramIndex++;
    }
    // RE-CLASSIFY (batch-5 lane K). The twin of `priority` above in every respect:
    // a plain enum-constrained column, validated at the edge against the SAME
    // taskTypeEnum task_create uses. `!== undefined` and not truthiness — there is
    // no falsy member of the enum today, but the truthiness form is how a future
    // legal value gets silently dropped. Named ONLY when the caller supplied one,
    // so an update that does not mention type never touches the column.
    if (classify.type !== undefined) {
        updates.push(`type = $${paramIndex}`);
        params.push(canonicalTaskType(classify.type));
        paramIndex++;
    }
    if (progress !== undefined) {
        updates.push(`progress = $${paramIndex}`);
        params.push(progress);
        paramIndex++;
    }
    // CURATE (T1 item 5): edit title / description / tags after the fact.
    if (title !== undefined) {
        updates.push(`title = $${paramIndex}`);
        params.push(title);
        paramIndex++;
    }
    // Remembered so the description-history expression below can compare the OLD
    // value against the NEW one without binding the same text twice.
    let descriptionParamIndex = 0;
    if (description !== undefined) {
        descriptionParamIndex = paramIndex;
        updates.push(`description = $${paramIndex}`);
        params.push(description);
        paramIndex++;
    }
    if (tags !== undefined) {
        updates.push(`tags = $${paramIndex}`);
        params.push(tags);
        paramIndex++;
    }
    // P5.5 / migration 093. Named ONLY when the caller supplied one, so an update
    // that predates P5.5 emits the identical SET clause it emitted before — and on a
    // pre-093 database these identifiers never reach Postgres at all.
    // `!== undefined` and not a truthiness test: `null` is a legitimate, meaningful
    // value here (the caller CLEARING the field), and `blockedOn: null` under a
    // truthiness test would be silently ignored — which is the same
    // silently-dropped-intent defect assertBlockedOnWritable exists to prevent, one
    // layer down and in the path that is actually easy to get wrong.
    // DEPENDENCIES. `!== undefined` and not a truthiness test, so an
    // explicit `[]` CLEARS them rather than being silently ignored — the gate above has
    // already refused the one combination that must not reach here (erasing the only
    // channel justifying a blocked row). Omitted leaves the column unnamed.
    if (dependencies !== undefined) {
        updates.push(`dependencies = $${paramIndex}`);
        params.push(dependencies);
        paramIndex++;
    }

    if (waiting.blockedOn !== undefined) {
        updates.push(`blocked_on = $${paramIndex}`);
        params.push(waiting.blockedOn);
        paramIndex++;
    }
    if (waiting.dueAt !== undefined) {
        updates.push(`due_at = $${paramIndex}`);
        params.push(waiting.dueAt);
        paramIndex++;
    }
    // migration 101: named ONLY when the caller supplied one.
    // tasks_stage_status_sync (BEFORE UPDATE) derives `status` from it — see the
    // migration for the full rule, and updateTaskStatus's own `status` handling
    // above for why an app-side `completed_at`/`closed_at` COALESCE is unnecessary
    // either way (094/098/099's triggers own those columns outright).
    if (stage !== undefined) {
        updates.push(`stage = $${paramIndex}`);
        params.push(stage);
        paramIndex++;
    }
    // ── ONE `metadata = ...` ASSIGNMENT, COMPOSED ────────────
    // Three things can now write this column in a single update: the shallow
    // metadata merge, the note-log append, and the description-history preserve.
    // Postgres rejects two assignments to one column, so they NEST — each takes
    // the previous expression as its input — and exactly one SET clause is emitted.
    // The order is deliberate: the caller's own metadata merge runs first, so a
    // caller cannot clobber the log entry this same call is recording.
    let metadataExpr: string | null = null;
    if (metadata !== undefined) {
        // METADATA MERGE (T1 item 6): shallow-merge incoming over existing in SQL
        // (atomic; no read-modify-write race) instead of the old wholesale REPLACE
        // that silently dropped untouched keys. Explicit null deletes that key.
        const merge = metadataMergeSql('metadata', paramIndex, metadata);
        metadataExpr = merge.expr;
        params.push(...merge.params);
        paramIndex += merge.params.length;
    }

    // THE PUNCH LIST LANE (migration 101). Shallow-merges into
    // `metadata.punch` ATOMICALLY in SQL (no read-modify-write race for the actual
    // write — the completeness gate's own SELECT above is a separate, deliberately
    // non-transactional pre-check). Nests on `metadataExpr` exactly like `notes`/
    // `description` below: the caller's own top-level metadata merge runs first, so
    // a caller cannot clobber a punch field this same call is also setting via the
    // sub-key path (order matches this file's existing composition contract).
    if (punch !== undefined) {
        const merge = punchMergeSql(metadataExpr ?? 'metadata', paramIndex, punch);
        metadataExpr = merge.expr;
        params.push(...merge.params);
        paramIndex += merge.params.length;
    }

    // THE APPEND AFFORDANCE. `notes` is why this task exists: "record where this
    // task now stands" had no home, so callers reached for `description`, which is
    // a silent full replace, and destroyed the spec. This APPENDS and cannot lose
    // anything — the entry is built inside the UPDATE so two concurrent notes
    // cannot overwrite each other.
    if (annotate.notes !== undefined) {
        const notesParam = paramIndex;
        params.push(JSON.stringify([{
            at: new Date().toISOString(),
            // NEVER invented: an unattributed note says so rather than guessing.
            actor: actor ?? null,
            note: annotate.notes,
        }]));
        paramIndex++;
        const appended = appendJsonbLogSql(
            metadataExpr ?? 'metadata',
            TASK_NOTE_LOG_KEY,
            `$${notesParam}::jsonb`,
            paramIndex,
            TASK_NOTES_CONFIG.maxNoteEntries,
        );
        metadataExpr = appended.expr;
        params.push(...appended.params);
        paramIndex += appended.params.length;
    }

    // THE REPLACE BECOMES RECOVERABLE. `description` stays a full replace — every
    // existing caller keeps working — but the text it replaces is PRESERVED in the
    // same record instead of being destroyed. A bare `description` inside a SET
    // expression is the OLD row's value, which is precisely the value that would
    // otherwise be gone. Nothing is recorded when the old description was empty or
    // unchanged: the entries expression yields `[]` and the append is a no-op.
    if (description !== undefined) {
        const actorParam = paramIndex;
        params.push(actor ?? null);
        paramIndex++;
        const entriesExpr = `CASE
            WHEN COALESCE(description, '') = '' OR description = $${descriptionParamIndex}
            THEN '[]'::jsonb
            ELSE jsonb_build_array(jsonb_build_object(
                'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'actor', $${actorParam}::text,
                'description', description
            ))
        END`;
        const preserved = appendJsonbLogSql(
            metadataExpr ?? 'metadata',
            TASK_DESCRIPTION_HISTORY_KEY,
            entriesExpr,
            paramIndex,
            TASK_NOTES_CONFIG.maxDescriptionHistory,
        );
        metadataExpr = preserved.expr;
        params.push(...preserved.params);
        paramIndex += preserved.params.length;
    }

    if (metadataExpr !== null) {
        updates.push(`metadata = ${metadataExpr}`);
    }
    return { updates, params, paramIndex };
}
