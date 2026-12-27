/**
 * taskUpdateUow — runs a task write's row changes and its op_events row as one unit of work, for the three
 * ops that edit existing tasks: task_update, cancel_task and task_bulk_update (mirrors taskCreateUow).
 * handlers/tasks.ts does ALL preparation before a unit opens — gates, punch rules, the session lookup — and
 * everything slow or remote (the re-embed, declared limbs, claim audit, session activity) after it commits, so
 * no connection is held and no transaction is open while any of that happens.
 *
 * Inside `unitOfWork.run` there is exactly the row write and the op_events append, which `run` performs as the
 * LAST statement. The unit always runs in strict mode: an append failure rolls the task rows back and the call
 * rejects. A call the claim fence refuses throws inside the unit, so it writes neither a task change nor an event.
 *
 * With no CallContext the call cannot name who did it: it is counted and takes the pre-unit-of-work path.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import type { CallContext } from '../identity/callContext.js';

/** The op_events `op_id` of a single-task update. */
export const TASK_UPDATE_OP_ID = 'task_update';
/** The op_events `op_id` of a cancel. */
export const CANCEL_TASK_OP_ID = 'cancel_task';
/** The op_events `op_id` of a bulk update. */
export const TASK_BULK_UPDATE_OP_ID = 'task_bulk_update';

export type TaskUpdateOpId = typeof TASK_UPDATE_OP_ID | typeof CANCEL_TASK_OP_ID;

/** The identity of a task write that runs on a unit of work. */
export interface TaskWriteUnit {
  call: CallContext;
  opId: TaskUpdateOpId;
}

const withoutCall: Record<string, number> = {
  [TASK_UPDATE_OP_ID]: 0,
  [CANCEL_TASK_OP_ID]: 0,
  [TASK_BULK_UPDATE_OP_ID]: 0,
};

/** Record that an op arrived with no CallContext and took the legacy path. */
export function recordTaskWriteWithoutCall(opId: string): void {
  withoutCall[opId] = (withoutCall[opId] ?? 0) + 1;
}

/** How many calls of `opId` arrived with no CallContext since process start. */
export function taskWriteWithoutCallCount(opId: string): number {
  return withoutCall[opId] ?? 0;
}

/**
 * Run a single task's UPDATE and its op_events row (target: the task) in one strict transaction.
 * `write` receives the unit's connection and returns the updated row, which supplies the event.
 */
export function runTaskUpdateUnit<R extends { id: string; project_id: string; status: string; stage: string | null }>(
  unit: TaskWriteUnit,
  pool: Pick<Pool, 'connect'>,
  sessionId: string | null,
  fields: string[],
  write: (q: Queryable) => Promise<R>,
): Promise<R> {
  return runUnitOfWork(
    { opId: unit.opId, effect: 'write', mode: 'strict', who: whoFromCall(unit.call, sessionId) },
    async (handle) => {
      const row = await write(handle);
      return {
        result: row,
        // Ids and short labels only — never a title, description, tag or metadata value.
        event: {
          targetType: 'task',
          targetId: row.id,
          projectId: row.project_id,
          data: { status: row.status, stage: row.stage ?? null, fields: fields.join(',') },
        },
      };
    },
    { pool }
  );
}

/** Thrown inside a bulk unit that updated no row: nothing changed, so no event is owed and the unit rolls back. */
class BulkWroteNothing<W> extends Error {
  constructor(readonly written: W) {
    super('bulk update wrote no row');
  }
}

/**
 * Run a bulk update's writes and ONE op_events row (target_id null, `data.task_count`) in one strict transaction.
 * `write` returns the rows it updated. A call that updated nothing (every row held by a live claim) changed nothing,
 * so it appends no event: its unit rolls back and the call resolves with what `write` returned.
 */
export async function runBulkUpdateUnit<W extends { rows: Array<{ project_id?: string | null }> }>(
  call: CallContext,
  pool: Pick<Pool, 'connect'>,
  sessionId: string | null,
  summary: { status: string | null; stage: string | null },
  write: (q: Queryable) => Promise<W>,
): Promise<W> {
  try {
    return await runUnitOfWork(
      { opId: TASK_BULK_UPDATE_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, sessionId) },
      async (handle) => {
        const written = await write(handle);
        if (written.rows.length === 0) throw new BulkWroteNothing(written);
        const projectIds = new Set(written.rows.map((r) => r.project_id ?? null));
        return {
          result: written,
          event: {
            targetType: 'task',
            targetId: null,
            projectId: projectIds.size === 1 ? ([...projectIds][0] ?? null) : null,
            data: { task_count: written.rows.length, status: summary.status, stage: summary.stage },
          },
        };
      },
      { pool }
    );
  } catch (error) {
    if (error instanceof BulkWroteNothing) return error.written as W;
    throw error;
  }
}
