/**
 * The task_list / grand-total reads: borrow a connection, run the repo statement, map the rows.
 * The SQL (filter builder, SELECT, COUNT) lives in repos/taskListRepo.ts; both reads take ONE
 * TaskFilterInput so the page and its total cannot be filtered differently.
 */
import type { Pool } from 'pg';
import { selectTaskRows, countTaskRows } from '../../repos/taskListRepo.js';
import type { Task } from '../../types/task.js';
import type { TaskFilterInput, TaskPageInput } from '../../types/taskList.js';
import { mapTask } from './mapTask.js';

export async function runListTasks(pool: Pool, filter: TaskFilterInput, page: TaskPageInput): Promise<Task[]> {
    const client = await pool.connect();
    try {
        const rows = await selectTaskRows(client, filter, page);
        return rows.map(row => mapTask(row));
    } finally {
        client.release();
    }
}

export async function runCountTasks(pool: Pool, filter: TaskFilterInput): Promise<number> {
    const client = await pool.connect();
    try {
        return await countTaskRows(client, filter);
    } finally {
        client.release();
    }
}
