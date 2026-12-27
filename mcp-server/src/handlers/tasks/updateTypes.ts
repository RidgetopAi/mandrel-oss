/**
 * Types of the task_update write path. Defined here (not in handlers/tasks.ts) so the update
 * modules can name them without importing the handler; handlers/tasks.ts re-exports the two
 * public interfaces so every existing import keeps resolving.
 */
import type { TaskWaitingFields } from '../../services/taskBlockedOnCapability.js';
import type { StageRuleReport } from '../../config/taskStageConfig.js';
import type { MergeRuleReport } from '../../config/punchMergeRuleConfig.js';

/**
 * The ANNOTATE fields, kept in their own trailing object for the same
 * reason `waiting` is: `updateTaskStatus` already takes fourteen positional parameters,
 * and a fifteenth positional argument is how a call site silently passes the right value
 * in the wrong slot.
 */
export interface TaskAnnotateFields {
    /** A status note. APPENDS to `metadata.noteLog`; never touches `description`. */
    notes?: string;
}

/**
 * Batch-5 lane K — the CLASSIFY field, in its own trailing object for exactly the reason
 * `waiting` and `annotate` are: this signature is already long enough that a further
 * positional argument is how a call site silently passes the right value in the wrong slot.
 *
 * `type` is a real `tasks` column that `task_create` writes and `task_list` filters on, and
 * this UPDATE path had no way to write it at all — the value set is owned by `taskTypeEnum`
 * in middleware/validation.ts (one definition, mirroring the DB CHECK constraint), so this
 * handler deliberately does NOT re-state the list.
 */
export interface TaskClassifyFields {
    /** The task's `type`. Omitted => the UPDATE does not name the column at all. */
    type?: string;
}

/** updateTaskStatus's arguments, by name. Field meanings: see TasksHandler.updateTaskStatus. */
export interface UpdateTaskArgs {
    taskId: string;
    status?: string;
    assignedTo?: string;
    metadata?: any;
    connectionId?: string;
    priority?: string;
    progress?: number;
    title?: string;
    description?: string;
    tags?: string[];
    actor?: string;
    claimId?: string;
    force?: boolean;
    waiting: TaskWaitingFields;
    dependencies?: string[];
    annotate: TaskAnnotateFields;
    classify: TaskClassifyFields;
    stage?: string;
    punch?: Record<string, any>;
    dependsOnMirrorOnly: boolean;
}

export interface UpdateTaskResult {
    tagWarnings: string[];
    descriptionPreserved: boolean;
    stageRule?: StageRuleReport;
    mergeRule?: MergeRuleReport;
}
