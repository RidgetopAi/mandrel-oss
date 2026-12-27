/**
 * The task_progress_summary read: run the two repo statements and shape the rows into the
 * summary the route renders (counts, percentages, the overall fallback). The SQL lives in
 * repos/taskProgressRepo.ts; the shaping below moved out of TasksHandler unchanged.
 */
import type { Pool } from 'pg';
import { selectProgressRows, selectOverallTotals, type ProgressGroupBy } from '../../repos/taskProgressRepo.js';

export type { ProgressGroupBy } from '../../repos/taskProgressRepo.js';

export interface TaskProgressSummary {
    totalTasks: number;
    groupedProgress: Array<{
        group: string;
        totalTasks: number;
        completedTasks: number;
        completionPercentage: number;
        pendingTasks: number;
        inProgressTasks: number;
        blockedTasks: number;
    }>;
    overallProgress: {
        completed: number;
        total: number;
        percentage: number;
    };
}

export async function runTaskProgressSummary(
    pool: Pool,
    projectId: string,
    groupBy: ProgressGroupBy,
    includeArchived: boolean,
): Promise<TaskProgressSummary> {
    const client = await pool.connect();
    try {
        const rows = await selectProgressRows(client, projectId, groupBy, includeArchived);

        // Get overall totals if no grouped results
        if (rows.length === 0) {
            const overall = await selectOverallTotals(client, projectId, includeArchived);

            return {
                totalTasks: parseInt(overall.total_tasks) || 0,
                groupedProgress: [],
                overallProgress: {
                    completed: parseInt(overall.completed_tasks) || 0,
                    total: parseInt(overall.total_tasks) || 0,
                    percentage: overall.total_tasks > 0
                        ? Math.round((parseInt(overall.completed_tasks) / parseInt(overall.total_tasks)) * 100)
                        : 0
                }
            };
        }

        const firstRow = rows[0];
        const overallTotal = parseInt(firstRow.overall_total) || 0;
        const overallCompleted = parseInt(firstRow.overall_completed) || 0;
        const overallPercentage = overallTotal > 0 ? Math.round((overallCompleted / overallTotal) * 100) : 0;

        return {
            totalTasks: overallTotal,
            groupedProgress: rows.map(row => ({
                group: row.group_name || 'ungrouped',
                totalTasks: parseInt(row.total_tasks) || 0,
                completedTasks: parseInt(row.completed_tasks) || 0,
                completionPercentage: parseFloat(row.completion_percentage) || 0,
                pendingTasks: parseInt(row.pending_tasks) || 0,
                inProgressTasks: parseInt(row.in_progress_tasks) || 0,
                blockedTasks: parseInt(row.blocked_tasks) || 0
            })),
            overallProgress: {
                completed: overallCompleted,
                total: overallTotal,
                percentage: overallPercentage
            }
        };
    } finally {
        client.release();
    }
}
