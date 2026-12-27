/**
 * projectDeleteUow — runs project_delete's DELETE and its op_events row as one strict unit of work.
 *
 * The handler does all preparation before the unit opens (resolution, the child-count survey, the
 * refusal gates, the session lookup here) so nothing slow runs while the connection is held. Inside
 * the unit there is exactly the DELETE and the op_events append, which `run` performs as the LAST
 * statement: an append failure rolls the delete back and the call rejects.
 *
 * op_events has no foreign key to projects, so the project's cascade removes none of its event rows:
 * this call's row, and every earlier row that names the project, survive the delete.
 *
 * With no CallContext nothing is known of who did it: the unit still runs, and its row carries a null
 * `who` (NO_CALL_WHO), as the other ops that take an optional call do.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { whoFromCall, NO_CALL_WHO } from './callWho.js';
import type { CallContext } from '../identity/callContext.js';
import { deleteProjectRow } from '../repos/projectDeleteRepo.js';

export const PROJECT_DELETE_OP_ID = 'project_delete';

/** The call of a project_delete: present only when the route context carries a CallContext. */
export interface ProjectDeleteCall {
  call: CallContext;
  /** The connection the session lookup is scoped to, when the route has one. */
  connectionId?: string;
}

/** Delete project `projectId` and append its event, in one strict unit. Returns the number of project rows deleted. */
export async function runProjectDelete(pool: Pool, projectId: string, deleteCall: ProjectDeleteCall | undefined): Promise<number> {
  let who = NO_CALL_WHO;
  if (deleteCall) {
    // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
    const { SessionTracker } = await import('./session/SessionTracker.js');
    const sessionId = await SessionTracker.getActiveSession(deleteCall.connectionId, { actor: deleteCall.call.actor });
    who = whoFromCall(deleteCall.call, sessionId);
  }
  return runUnitOfWork(
    { opId: PROJECT_DELETE_OP_ID, effect: 'write', mode: 'strict', who },
    async (handle) => {
      const deleted = await deleteProjectRow(handle, projectId);
      return {
        result: deleted,
        event: { targetType: 'project', targetId: projectId, projectId, data: {} },
      };
    },
    { pool },
  );
}
