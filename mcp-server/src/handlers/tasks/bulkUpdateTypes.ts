/** The shapes the three task_bulk_update steps (handlers/tasks/bulkUpdate.ts) pass between them. */
import type { Task } from '../../types/task.js';
import type { StageRuleReport } from '../../config/taskStageConfig.js';
import type { MergeRuleReport } from '../../config/punchMergeRuleConfig.js';

export interface BulkUpdateFields {
    status?: Task['status'];
    assignedTo?: string;
    priority?: Task['priority'];
    type?: Task['type'];
    metadata?: Record<string, any>;
    notes?: string;
    projectId?: string; // For validation only
    force?: boolean;
    /**
     * `undefined` = the caller said nothing (the column is not named in the SET clause at
     * all); `null` = the caller explicitly CLEARED it. Different intents, kept different,
     * which is why this is `| null` and not a plain optional.
     */
    blockedOn?: string | null;
    /** Applied to ALL targeted rows. */
    stage?: string;
    /** Shallow-merged into each targeted row's `metadata.punch`. */
    punch?: Record<string, any>;
}

export interface BulkUpdateResult {
    totalRequested: number;
    successfullyUpdated: number;
    failed: number;
    updatedTaskIds: string[];
    errors: string[];
    stageRules?: Array<StageRuleReport & { taskId: string }>;
    mergeRules?: Array<MergeRuleReport & { taskId: string }>;
}

export interface BulkPrepared {
    updates: BulkUpdateFields;
    stageRules: Array<StageRuleReport & { taskId: string }>;
    mergeRules: Array<MergeRuleReport & { taskId: string }>;
}

export interface BulkWritten {
    rows: any[];
    updatedTaskIds: string[];
    fencedIds: string[];
    bulkFencing: boolean;
    force: boolean | undefined;
}
