/**
 * The shapes the task_list read path shares between the handler and repos/taskListRepo.ts.
 * Lives under types/ so the repo never reaches up into the handler layer; the handler
 * re-exports TaskListOptions so every existing importer is unchanged.
 */
import type { TaskListSort } from '../config/blockedOnConfig.js';

/**
 * The deadline-aware half of a `task_list` request.
 *
 * A SEPARATE OBJECT, not two more positional params: listTasks already takes eleven, and
 * the eleventh is a boolean — the next caller to add one in the wrong slot would pass a
 * filter as a flag and get a wrong list with no error. It also keeps the three consumers
 * (listTasks / countTasks / buildTaskFilter) taking ONE value, so the LIST and its GRAND
 * TOTAL cannot be filtered differently, which is the property countTasks exists to hold.
 */
export interface TaskListOptions {
    /**
     * Upper bound on `due_at`, inclusive, as an ISO-8601 instant. Rows with NO deadline are
     * EXCLUDED — "not due before X" and "has no deadline" are different answers.
     */
    dueBefore?: string;
    /** Which ordering to apply. Validated against TASK_LIST_SORTS at the tool boundary. */
    sort?: TaskListSort;
    /**
     * THE FLOW FILTERS. Lower bound on `created_at` and upper bound on
     * `created_at`, both inclusive, as ISO-8601 instants.
     *
     * WHY THEY DID NOT EXIST AND WHY IT COST: `dueBefore` filters the DEADLINE only, so there
     * was NO way to ask "what was filed this week". Answering "do we generate more tasks than
     * we close?" therefore cost a full list sweep of 1,212 rows plus 1,212 `task_details`
     * calls — which means the report gets run once, by hand, and never again.
     */
    createdAfter?: string;
    createdBefore?: string;
    /**
     * Lower bound on `closed_at` (migration 098), inclusive. Rows that are still OPEN are
     * excluded — "not closed since X" and "never closed" are different answers, and the
     * clause says so explicitly rather than leaving it to NULL comparison semantics.
     *
     * DELIBERATELY `closedAfter` AND NOT `completedAfter`, which is what the gap was
     * originally filed as. A flow question that counts only completions is the WRONG
     * QUESTION — it is exactly the arithmetic that hid the 2026-08-19 cull of 107 tasks,
     * the single largest outflow event in our history, because those tasks were cancelled
     * rather than completed. `closed_at` covers both terminal doors; `completedAt` remains
     * on the record for anyone who genuinely wants completions only.
     *
     * Guarded by assertClosedAtQueryable at the tool boundary — on a pre-098 database this
     * is REFUSED, never silently dropped.
     */
    closedAfter?: string;
    /**
     * THE PUNCH LIST LANE FILTER (migration 101). A single stage or an
     * array of stages ("everything in ready or claimed" is one call). Rows with stage NULL
     * (cancelled, or a legacy row) never match.
     */
    stage?: string | string[];
}

/** The filter half of a task_list / count request: ONE value, so list and total cannot diverge. */
export interface TaskFilterInput {
    projectId: string;
    assignedTo?: string;
    status?: string;
    type?: string;
    tags?: string[];
    priority?: string;
    phase?: string;
    statuses?: string[];
    includeArchived?: boolean;
    opts?: TaskListOptions;
}

/** The paging half of a task_list request. */
export interface TaskPageInput {
    limit?: number;
    offset?: number;
}
