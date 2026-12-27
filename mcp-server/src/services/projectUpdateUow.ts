/**
 * projectUpdateUow — runs project_update's UPDATE and its op_events row as one strict unit of work
 * (mirrors projectDeleteUow / contextUpdateUow).
 *
 * The route does all preparation before the unit opens (project resolution, the rename-collision check, the
 * connection-scoped session lookup here); the current-project read runs after the commit. Inside
 * `unitOfWork.run` there is exactly the UPDATE and the op_events append, which `run` performs as the LAST
 * statement: an append failure rolls the row change back and the call rejects. An UPDATE that matched no row
 * changed nothing, so it appends no event: the unit rolls back and the call resolves `undefined`.
 *
 * The event names the project and the updated field NAMES only — never a name, description, url, directory or
 * metadata value. With no CallContext the call cannot name who did it: it is counted and runs on the pool.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import type { ArchiveCall } from './archiveUow.js';

export const PROJECT_UPDATE_OP_ID = 'project_update';

let withoutCall = 0;

/** How many project_update calls arrived with no CallContext and took the pre-unit-of-work path since process start. */
export function projectUpdateWithoutCallCount(): number {
  return withoutCall;
}

/** Thrown inside the unit when the UPDATE matched no row: nothing changed, so no event is owed. */
class ProjectUpdateWroteNothing extends Error {
  constructor() {
    super('project update matched no row');
  }
}

/**
 * Run `write` (the UPDATE ... RETURNING, resolving the rows it changed) and its op_events row in one strict
 * transaction when `updateCall` is present; on the pool, counted, when it is not. Resolves `undefined` when
 * no row was changed, with nothing written.
 */
export async function runProjectUpdate(
  pool: Pool,
  projectId: string,
  updatedFields: readonly string[],
  updateCall: ArchiveCall | undefined,
  write: (q: Queryable) => Promise<{ rows: any[] }>,
): Promise<any | undefined> {
  if (!updateCall) {
    withoutCall += 1;
    return (await write(pool)).rows[0];
  }
  const { call, connectionId } = updateCall;
  // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
  const { SessionTracker } = await import('./session/SessionTracker.js');
  const sessionId = await SessionTracker.getActiveSession(connectionId, { actor: call.actor });
  try {
    return await runUnitOfWork(
      { opId: PROJECT_UPDATE_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, sessionId) },
      async (handle) => {
        const row = (await write(handle)).rows[0];
        if (!row) throw new ProjectUpdateWroteNothing();
        return {
          result: row,
          event: { targetType: 'project' as const, targetId: projectId, projectId, data: { fields: updatedFields.join(',') } },
        };
      },
      { pool },
    );
  } catch (error) {
    if (error instanceof ProjectUpdateWroteNothing) return undefined;
    throw error;
  }
}
