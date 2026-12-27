/**
 * taskListRepo — the ONLY SQL home of the task_list read path (W3.3 part 3). The shared filter
 * builder, the paged SELECT and the grand-total COUNT live in ONE file on purpose: the archived
 * predicate the builder emits and every statement that interpolates its clause sit together, so
 * list and total cannot be filtered differently and the archived-predicate sweep can see both.
 * Every function that runs a statement takes a REQUIRED Queryable first (no default) and reads
 * no env. Moved verbatim out of handlers/tasks.ts: same SQL text, same parameter order.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { taskPriorityRankCaseSql } from '../config/taskPriorityConfig.js';
import { DUE_AT_COLUMN } from '../config/blockedOnConfig.js';
import { CLOSED_AT_COLUMN } from '../config/taskLifecycleConfig.js';
import { phaseTagCandidates } from '../config/phaseTagConfig.js';
import type { TaskFilterInput, TaskPageInput } from '../types/taskList.js';

/**
 * Build the shared WHERE clause + params for task listing/counting. ONE source of
 * truth so `listTasks` (the limited slice) and `countTasks` (the grand total) filter
 * IDENTICALLY — the undercount bug was `total` reporting the returned
 * slice length while the real matching count was larger. Returns the clause (starting
 * with `WHERE project_id = $1 ...`) and the positional params; the caller appends its
 * own ORDER/LIMIT/OFFSET using `nextParamIndex`.
 */
export function buildTaskFilter(f: TaskFilterInput): { clause: string; params: any[]; nextParamIndex: number } {
    const { projectId, assignedTo, status, type, tags, priority, phase, statuses, includeArchived, opts } = f;
    // SOFT-DELETE: exclude archived tasks by DEFAULT (archived_at
    // IS NULL); includeArchived:true returns them too. Constant predicate, no param.
    const archivedFilter = includeArchived ? '' : ' AND archived_at IS NULL';
    let clause = `WHERE project_id = $1${archivedFilter}`;
    const params: any[] = [projectId];
    let paramIndex = 2;

    if (assignedTo) {
        clause += ` AND assigned_to = $${paramIndex}`;
        params.push(assignedTo);
        paramIndex++;
    }

    // Handle single status vs multiple statuses
    if (statuses && statuses.length > 0) {
        const statusPlaceholders = statuses.map(() => `$${paramIndex++}`).join(', ');
        clause += ` AND status IN (${statusPlaceholders})`;
        params.push(...statuses);
    } else if (status) {
        clause += ` AND status = $${paramIndex}`;
        params.push(status);
        paramIndex++;
    }

    if (type) {
        clause += ` AND type = $${paramIndex}`;
        params.push(type);
        paramIndex++;
    }

    // Tag filtering - match ANY of the provided tags
    if (tags && tags.length > 0) {
        clause += ` AND tags && $${paramIndex}`;
        params.push(tags);
        paramIndex++;
    }

    if (priority) {
        clause += ` AND priority = $${paramIndex}`;
        params.push(priority);
        paramIndex++;
    }

    // PHASE FILTERING — MATCH EVERY SPELLING OF THE PHASE, NOT ONE.
    //
    // This used to build the single literal `phase-${phase}` (twice, OR'd against
    // itself — two spellings of one predicate, which is its own small joke about this
    // bug). A task tagged `phase:5` or `phase5` was therefore INVISIBLE to the filter
    // built to find it, and the caller saw `total: 0` — indistinguishable from a phase
    // that has no tasks. Verified at the live tool surface before the fix:
    // task_list(projectId:"my-project", phase:"5") returned total:0 with phase:5 and
    // phase5 tasks in that project.
    //
    // `phaseTagCandidates` states the grammar in ONE place (config/phaseTagConfig.ts),
    // including WHY this tolerates rather than closing the vocabulary, and why it
    // cannot reuse the collision fold. This covers the band a collision-based remedy
    // structurally cannot: `phase:2c` and `phase:5` have NO `phase-` counterpart, so
    // no pairing of spellings found in the data will ever name them — candidates are
    // generated from the QUERY, so their existence in the data is irrelevant.
    //
    // MEASURED, prod, largest project (1209 live tasks): 3.5ms vs 0.5ms for the old
    // predicate, same `idx_tasks_live` bitmap scan for the project — the tags array was
    // never index-searched under either form, so this costs an unnest per candidate row
    // and no plan regression. `EXPLAIN (ANALYZE, BUFFERS)` output is in the run report.
    if (phase) {
        // NEVER DROP THE PREDICATE. A whitespace-only phase yields no candidates, and
        // omitting the clause would answer "tasks in phase ' '" with the WHOLE backLOG —
        // the same failure mode assertDueAtQueryable exists to prevent one filter over.
        // An empty candidate array matches nothing, which is what the old literal
        // `phase- ` did too, so a caller who filters on nonsense still gets nothing.
        const candidates = phaseTagCandidates(phase);
        clause += ` AND EXISTS (SELECT 1 FROM unnest(tags) AS phase_tag` +
                  ` WHERE lower(phase_tag) = ANY($${paramIndex}::text[]))`;
        params.push(candidates);
        paramIndex++;
    }

    // THE DEADLINE FILTER. `due_at IS NOT NULL` is stated EXPLICITLY
    // rather than left to the comparison: a NULL compared to anything is NULL, so the
    // rows would be excluded either way — but a reader of this clause should not have
    // to know that to know whether "no deadline" counts as "not due before X". It does
    // not, and this says so.
    if (opts?.dueBefore) {
        clause += ` AND ${DUE_AT_COLUMN} IS NOT NULL AND ${DUE_AT_COLUMN} <= $${paramIndex}`;
        params.push(opts.dueBefore);
        paramIndex++;
    }

    // THE FLOW FILTERS. `created_at` is NOT NULL on every row by
    // schema, so these two need no IS NOT NULL guard and no capability probe — a
    // difference from both the deadline filter above and the close filter below that is
    // worth noticing rather than copying a guard for symmetry.
    if (opts?.createdAfter) {
        clause += ` AND created_at >= $${paramIndex}`;
        params.push(opts.createdAfter);
        paramIndex++;
    }
    if (opts?.createdBefore) {
        clause += ` AND created_at <= $${paramIndex}`;
        params.push(opts.createdBefore);
        paramIndex++;
    }

    // THE CLOSE FILTER. `closed_at IS NOT NULL` is stated EXPLICITLY rather than left to
    // the comparison — a NULL compared to anything is NULL so open rows are excluded
    // either way, but a reader of this clause should not have to know that to know
    // whether "still open" counts as "not closed after X". It does not, and this says so.
    // Same reasoning as the deadline clause above.
    //
    // REACHING THIS LINE MEANS THE COLUMN EXISTS: assertClosedAtQueryable has already run
    // at the tool boundary and REFUSED the call otherwise. That ordering is the contract —
    // this clause must never be built speculatively, because naming an absent column here
    // is a 42703 that takes down the whole task_list.
    if (opts?.closedAfter) {
        clause += ` AND ${CLOSED_AT_COLUMN} IS NOT NULL AND ${CLOSED_AT_COLUMN} >= $${paramIndex}`;
        params.push(opts.closedAfter);
        paramIndex++;
    }

    // THE PUNCH LIST LANE FILTER (migration 101). Single value or array, same shape as
    // `statuses` above. `stage IS NOT NULL` is stated explicitly for the same reason the
    // deadline/close filters state their guard: a NULL compared to any value is NULL so
    // a cancelled/legacy row is excluded either way, but a reader should not have to know
    // that to know whether "no stage recorded" counts as a match. It does not.
    if (opts?.stage !== undefined) {
        const stages = Array.isArray(opts.stage) ? opts.stage : [opts.stage];
        if (stages.length > 0) {
            const placeholders = stages.map(() => `$${paramIndex++}`).join(', ');
            clause += ` AND stage IS NOT NULL AND stage IN (${placeholders})`;
            params.push(...stages);
        }
    }

    return { clause, params, nextParamIndex: paramIndex };
}

/** The paged task_list SELECT (with the branch-membership join); raw rows, not yet mapped. */
export async function selectTaskRows(q: Queryable, f: TaskFilterInput, page: TaskPageInput): Promise<any[]> {
    const { limit, offset } = page;
    const { opts } = f;
    const { clause, params, nextParamIndex } = buildTaskFilter(f);
    let paramIndex = nextParamIndex;
    // DECLARED BRANCH MEMBERSHIP RIDES THE LIST.
    //
    // A task's branch is carried TWO unrelated ways — a `branch:<slug>` TAG naming a
    // workstream, and a `branch_memberships` row naming the SPINE RECORD it was
    // written on — and until now only the tag was readable off a LIST, because the
    // tag happens to live in `tags`. So every branch-keyed consumer of task_list
    // answered "which branch?" from the tag alone, and a task with a DECLARED
    // membership and no tag was counted as belonging to NOTHING. Measured by
    // a consumer running its branch board: its "no-branch open = 100",
    // labelled a drift signal, counted 14 declared spine members as branchless.
    // task_details has returned both carriers already; the LIST could not,
    // and the list is what a board reads.
    //
    // A JOIN, NOT A PER-ROW READ. The obvious workaround — call readMembershipOf per
    // returned row — is an N+1 on a paged list, and it trades a wrong number for a
    // slow one while leaving the wrong number reachable by everything else that asks.
    //
    // IT CANNOT FAN OUT, and that is a property of the schema rather than a hope:
    // branch_memberships_pkey is PRIMARY KEY (record_id), so the LEFT JOIN is
    // one-to-at-most-one. That matters because `total` comes from countTasks, which
    // does NOT join — a join that duplicated rows would make the page and the total
    // disagree, silently. Asserted in the contract test rather than left as a claim.
    //
    // The join projects a NARROW subquery instead of the whole table on purpose:
    // branch_memberships also has `project_id` and `created_at`, and the shared
    // filter clause + ORDER BY below name those columns UNQUALIFIED. Exposing them
    // would make this query ambiguous rather than wrong, which is the good failure —
    // but only until someone adds a column, so the projection is narrowed here.
    let query = `SELECT tasks.*,
                        bm.spine_id   AS membership_spine_id,
                        bm.spine_type AS membership_spine_type,
                        bm.source     AS membership_source
                   FROM tasks
                   LEFT JOIN (
                        SELECT record_id, spine_id::text AS spine_id, spine_type, source
                          FROM branch_memberships
                   ) bm ON bm.record_id = tasks.id
                   ${clause}`;

    // DEADLINE ORDER: `due_at ASC NULLS LAST` FIRST, then the
    // historical total order underneath it verbatim. Not a replacement — the
    // deadline column is null on all but a handful of rows, so without the
    // fall-through this ordering would be almost entirely arbitrary, and it is
    // OFFSET-paged (a partial order there shows one row twice and hides another).
    // The value is checked against the closed set, never interpolated from input:
    // this is the one place in the query built by string concatenation rather than
    // a bound parameter, because ORDER BY cannot take one.
    const dueFirst = opts?.sort === 'dueAt' ? `${DUE_AT_COLUMN} ASC NULLS LAST,\n                ` : '';

    query += ` ORDER BY
        ${dueFirst}${taskPriorityRankCaseSql('priority')} DESC,
        created_at DESC,
        -- TOTAL ORDER: priority + created_at tie routinely (a board
        -- of same-priority tasks filed in one batch), and this list is OFFSET-paged
        -- below — a partial order there can show a task twice and hide another. The
        -- PK is unique, stable under edits, and already indexed.
        id DESC`;

    // Apply LIMIT when provided. Previously absent: the zod-validated `limit`
    // param was accepted but never reached SQL, so `limit:3` returned ALL
    // rows. Guard the value (positive integer) before interpolating.
    if (limit !== undefined && Number.isInteger(limit) && limit > 0) {
        query += ` LIMIT $${paramIndex}`;
        params.push(limit);
        paramIndex++;
    }

    // A7: pagination. Apply OFFSET when provided so rows beyond the (default 10,
    // max 100) limit window are reachable. Mirrors context_search's offset. Guard
    // to a non-negative integer before interpolating.
    if (offset !== undefined && Number.isInteger(offset) && offset >= 0) {
        query += ` OFFSET $${paramIndex}`;
        params.push(offset);
        paramIndex++;
    }

    const result = await q.query(query, params);
    return result.rows;
}

/**
 * Count ALL tasks matching the SAME filter as `listTasks` (ignoring limit/offset).
 * This is the GRAND TOTAL the route reports as `total` — so a limited
 * / paginated response never silently under-reports how many tasks actually match.
 */
export async function countTaskRows(q: Queryable, f: TaskFilterInput): Promise<number> {
    const { clause, params } = buildTaskFilter(f);
    // SOFT-DELETE-VIA: clause — the archived predicate is INSIDE it, produced by
    // buildTaskFilter() above — the SAME builder listTasks uses, which is the whole
    // point of this method (the grand total must match the listed rows' filter
    // exactly). A literal predicate here would be a second copy that can drift.
    const result = await q.query(`SELECT COUNT(*)::int AS total FROM tasks ${clause}`, params);
    return result.rows[0]?.total ?? 0;
}
