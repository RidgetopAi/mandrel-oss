/**
 * taskCreateUow — runs the task INSERT and its op_events row as one unit of work (mirrors
 * contextStoreUow). handlers/tasks.ts createTask does ALL preparation before this is called —
 * validation, tag normalisation, the session lookup, the embedder — so no connection is held and no
 * transaction is open while anything slow or remote happens. Declared limbs, session activity,
 * tag-spelling warnings and every edge mint run after this returns, i.e. after COMMIT.
 *
 * Inside `unitOfWork.run` there is exactly the INSERT (repos/tasksRepo.insertTaskReturning, through
 * the unit's own connection) and the op_events append, which `run` performs as the LAST statement.
 * The unit always runs in strict mode: an append failure rolls the task back and the call rejects.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { insertTaskReturning } from '../repos/tasksRepo.js';
import { whoFromCall } from './callWho.js';
import type { CallContext } from '../identity/callContext.js';

/** The op_events `op_id` of a task create. */
export const TASK_CREATE_OP_ID = 'task_create';

let withoutCallCount = 0;

/** How many task creates arrived with no CallContext and took the legacy path. */
export function taskCreateWithoutCallCount(): number {
  return withoutCallCount;
}

type InsertStmt = Parameters<typeof insertTaskReturning>[1];

/**
 * The task INSERT for createTask. With a CallContext the INSERT and its op_events row share one strict
 * transaction. With no CallContext the call cannot name who did it: it is counted and INSERTs on `pool`.
 */
export async function insertTaskRow(
  call: CallContext | undefined,
  pool: Pool,
  sessionId: string | null,
  embedded: boolean,
  stmt: InsertStmt
): Promise<any> {
  if (!call) {
    withoutCallCount += 1;
    return insertTaskReturning(pool, stmt);
  }
  return runUnitOfWork(
    { opId: TASK_CREATE_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, sessionId) },
    async (handle) => {
      const row = await insertTaskReturning(handle, stmt);
      return {
        result: row,
        // Ids and short labels only — never the title or description.
        event: {
          targetType: 'task',
          targetId: row.id,
          projectId: row.project_id,
          data: { type: row.type, stage: row.stage ?? null, embedded },
        },
      };
    },
    { pool }
  );
}
