/**
 * sessionEndUow — runs the terminalizing writes of a session end (the finish, the productivity score and the
 * analytics session_end row) and exactly one op_events row as one unit of work (mirrors sessionOpsUow).
 *
 * The consume of the in-memory delta, its persist (with restore-on-failure) and the git file sync all run BEFORE the
 * unit, inside SessionLifecycleService.endSession, exactly as without a unit: the delta contract is unchanged and no
 * transaction is held across git. Inside `unitOfWork.run` there are only the three row writes and the op_events
 * append, which `run` performs as the LAST statement. The unit is strict: an append failure rolls the finish and the
 * analytics row back, the session stays open, and the call rejects. The delta was already persisted by then, so it is
 * kept once and a later successful end does not add it again.
 *
 * With no CallContext the call cannot name who did it: it is counted and writes on the process pool, as before (every
 * sweep and closer that ends a session arrives here). Event data carries the success status only.
 */
import type { CallContext } from '../identity/callContext.js';
import { db } from '../config/database.js';
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import { SessionRepo, AnalyticsEventsRepo } from './session/infra/db/index.js';
import type { EndSessionParams } from './session/infra/db/SessionRepo.js';

/** The op_events `op_id` of a session end. */
export const SESSION_END_OP_ID = 'session_end';

let withoutCall = 0;

/** How many session ends arrived with no CallContext and took the pre-unit-of-work path since process start. */
export function sessionEndWithoutCallCount(): number {
  return withoutCall;
}

export interface SessionEndWrite {
  finish: EndSessionParams;
  projectId: string | null;
  /** The analytics session_end row's metadata. */
  analytics: Record<string, unknown>;
  /** completed | abandoned: the only value the event carries. */
  successStatus: string;
}

/** Write the finish, the productivity score and the analytics row; in one unit with the op_events row when `call` is present. */
export async function runSessionEndWrite(w: SessionEndWrite, call: CallContext | undefined): Promise<void> {
  const { finish } = w;
  if (!call) {
    withoutCall += 1;
    await SessionRepo.finish(finish);
    await SessionRepo.updateProductivityScore(finish.sessionId, finish.productivityScore);
    await AnalyticsEventsRepo.insertSessionEvent(finish.sessionId, 'session_end', w.projectId, w.analytics, finish.durationMs);
    return;
  }
  await runUnitOfWork(
    { opId: SESSION_END_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, finish.sessionId) },
    async (handle) => {
      await SessionRepo.finish(finish, handle);
      await SessionRepo.updateProductivityScore(finish.sessionId, finish.productivityScore, handle);
      await AnalyticsEventsRepo.insertSessionEvent(finish.sessionId, 'session_end', w.projectId, w.analytics, finish.durationMs, handle);
      return {
        result: undefined,
        event: { targetType: null, targetId: null, projectId: w.projectId, data: { success_status: w.successStatus } },
      };
    },
    { pool: db },
  );
}
