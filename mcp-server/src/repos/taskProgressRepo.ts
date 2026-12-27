/**
 * taskProgressRepo — the ONLY SQL home of task_progress_summary (W3.3 part 3): the groupBy
 * expression switch, the grouped `WITH task_groups AS` statement and the no-groups overall
 * fallback. Every function takes a REQUIRED Queryable first (no default) and reads no env.
 * Moved verbatim out of handlers/tasks.ts: same SQL text, same parameters.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { phaseTagCanonicalSql, phaseTagRecognizerSql } from '../config/phaseTagConfig.js';

/** The GROUP BY / SELECT key expression for one groupBy value (a trusted constant, never input). */
export type ProgressGroupBy = 'phase' | 'status' | 'priority' | 'type' | 'assignedTo';

function progressGroupColumn(groupBy: ProgressGroupBy): string {
    let groupColumn: string;

    switch (groupBy) {
        case 'phase':
            // THE SECOND PHASE READ PATH, FIXED WITH THE FIRST.
            // `tag LIKE 'phase-%'` is task_list's bug one surface over: it saw the
            // dash spelling only, so a task tagged `phase:5` or `phase5` was absent
            // from the summary that is supposed to account for it. MEASURED on prod,
            // one large project, live tasks: 120 seen, 43 with a phase tag and no
            // `phase-` spelling at all — a quarter of the population missing from a
            // progress report, silently.
            //   WITH s AS (SELECT tk.id, tk.tags FROM tasks tk JOIN projects pr
            //              ON pr.id=tk.project_id WHERE pr.name='my-project'
            //              AND tk.archived_at IS NULL)
            //   SELECT count(*) FROM s WHERE EXISTS (SELECT 1 FROM unnest(tags) g
            //          WHERE lower(g) ~ '^phase[-_:. ]?[a-z0-9]')
            //     AND NOT EXISTS (SELECT 1 FROM unnest(tags) g WHERE g LIKE 'phase-%');
            //
            // The key is CANONICALISED rather than taken raw, so the spellings of one
            // phase form ONE group instead of three side by side — and so the ORDER BY
            // below, which matches `^phase-[0-9]+$`, sorts them numerically as it was
            // always meant to instead of dumping `phase3` into its ELSE 999 bucket.
            // ORDER BY tag makes the pick deterministic for a task carrying two
            // spellings; the previous bare LIMIT 1 took whatever the array yielded.
            groupColumn = `(
                SELECT ${phaseTagCanonicalSql('tag')}
                FROM unnest(tags) as tag
                WHERE ${phaseTagRecognizerSql('tag')}
                ORDER BY tag
                LIMIT 1
            )`;
            break;
        case 'status':
            groupColumn = 'status';
            break;
        case 'priority':
            groupColumn = 'priority';
            break;
        case 'type':
            groupColumn = 'type';
            break;
        case 'assignedTo':
            groupColumn = 'COALESCE(assigned_to, \'unassigned\')';
            break;
        default:
            groupColumn = 'status';
    }
    return groupColumn;
}

/** Grouped progress rows (with the overall totals cross-joined onto each). */
export async function selectProgressRows(q: Queryable, projectId: string, groupBy: ProgressGroupBy, includeArchived: boolean): Promise<any[]> {
    const groupColumn = progressGroupColumn(groupBy);
    // RECONCILE WITH task_list: task_list excludes archived tasks
    // by DEFAULT, but this summary used to count them — so the board counts (e.g.
    // "todo" in the summary vs a status-filtered task_list) DISAGREED by exactly the
    // archived rows. Apply the SAME archived filter here (default exclude;
    // includeArchived:true to count them), so the two tools always reconcile.
    const archivedFilter = includeArchived ? '' : ' AND archived_at IS NULL';

    // Get grouped progress summary
    const progressQuery = `
        WITH task_groups AS (
            SELECT
                ${groupColumn} as group_name,
                COUNT(*) as total_tasks,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_tasks,
                SUM(CASE WHEN status = 'todo' THEN 1 ELSE 0 END) as pending_tasks,
                SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) as in_progress_tasks,
                SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) as blocked_tasks
            FROM tasks
            WHERE project_id = $1${archivedFilter}
                AND ${groupColumn} IS NOT NULL
            GROUP BY ${groupColumn}
        ),
        overall_stats AS (
            SELECT
                COUNT(*) as total_tasks,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_tasks
            FROM tasks
            WHERE project_id = $1${archivedFilter}
        )
        SELECT
            tg.group_name,
            tg.total_tasks,
            tg.completed_tasks,
            ROUND((tg.completed_tasks::numeric / tg.total_tasks::numeric) * 100, 1) as completion_percentage,
            tg.pending_tasks,
            tg.in_progress_tasks,
            tg.blocked_tasks,
            os.total_tasks as overall_total,
            os.completed_tasks as overall_completed,
            ROUND((os.completed_tasks::numeric / os.total_tasks::numeric) * 100, 1) as overall_percentage
        FROM task_groups tg
        CROSS JOIN overall_stats os
        ORDER BY
            CASE
                WHEN tg.group_name ~ '^phase-[0-9]+$' THEN
                    CAST(regexp_replace(tg.group_name, 'phase-', '') AS INTEGER)
                WHEN tg.group_name ~ '^phase-[0-9]+[a-zA-Z]+' THEN
                    CAST(regexp_replace(regexp_replace(tg.group_name, 'phase-', ''), '[a-zA-Z].*', '') AS INTEGER) + 0.5
                ELSE 999
            END,
            tg.group_name
    `;

    const result = await q.query(progressQuery, [projectId]);
    return result.rows;
}

/** The overall fallback: totals for a project whose grouping produced no rows. */
export async function selectOverallTotals(q: Queryable, projectId: string, includeArchived: boolean): Promise<any> {
    // Same archived predicate as selectProgressRows (task_list reconcile).
    const archivedFilter = includeArchived ? '' : ' AND archived_at IS NULL';
    const overallQuery = `
        SELECT
            COUNT(*) as total_tasks,
            SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_tasks
        FROM tasks
        WHERE project_id = $1${archivedFilter}
    `;
    const overallResult = await q.query(overallQuery, [projectId]);
    return overallResult.rows[0];
}
