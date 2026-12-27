/**
 * reprojectUow — runs project_move_record's record change, its followers, its edge re-stamps and its
 * op_events row as one strict unit of work (mirrors projectDeleteUow / projectUpdateUow).
 *
 * moveRecord does all preparation before the unit opens (destination resolution, record-id resolution,
 * the connection-scoped session lookup here), so nothing slow runs while the connection is held. Inside
 * `unitOfWork.run` there are exactly the move's statements and the op_events append, which `run` performs
 * as the LAST statement: an append failure rolls the record, every follower row and every edge back and
 * the call rejects. This path issues no BEGIN, COMMIT or ROLLBACK of its own.
 *
 * A move to the project the record is already in changes nothing, so it appends no event: the unit
 * rolls back and the call resolves with today's "already there" result.
 *
 * The event names the record (target_type context, decision or task) and the DESTINATION project, and
 * carries ids and numbers only: the source project id, the number of follower rows moved and the number
 * of edges the policy touched.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import type { ReprojectCall, ReprojectResult } from './reproject.js';

export const PROJECT_MOVE_RECORD_OP_ID = 'project_move_record';

/** Thrown inside the unit when the record is already in the destination: nothing changed, so no event is owed. */
class MoveWroteNothing extends Error {
  constructor(readonly result: ReprojectResult) {
    super('project_move_record: the record is already in the destination');
  }
}

/**
 * Run `steps` (the move's statements, on the unit's connection) and the op_events row in one strict
 * transaction. Resolves the move's result; an already-there move resolves its `moved: false` result
 * with nothing written.
 */
export async function runRecordMove(
  pool: Pool,
  moveCall: ReprojectCall,
  steps: (q: Queryable) => Promise<ReprojectResult>,
): Promise<ReprojectResult> {
  const { call, connectionId } = moveCall;
  // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
  const { SessionTracker } = await import('./session/SessionTracker.js');
  const sessionId = await SessionTracker.getActiveSession(connectionId, { actor: call.actor });
  try {
    return await runUnitOfWork(
      { opId: PROJECT_MOVE_RECORD_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, sessionId) },
      async (handle) => {
        const result = await steps(handle);
        if (!result.moved) throw new MoveWroteNothing(result);
        return {
          result,
          event: {
            targetType: result.recordType,
            targetId: result.recordId,
            projectId: result.toProject.id,
            data: {
              fromProjectId: result.fromProject.id || null,
              satellites: result.satellites.reduce((n, s) => n + s.rows, 0),
              edgesTouched: result.edges.touched,
            },
          },
        };
      },
      { pool },
    );
  } catch (error) {
    if (error instanceof MoveWroteNothing) return error.result;
    throw error;
  }
}
