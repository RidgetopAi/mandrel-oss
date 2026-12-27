/**
 * sessionOpsUow — runs `session_activity` and `session_pin` on the unit of work: the row change and exactly one
 * op_events row commit together, or neither does (mirrors branchPinUow / contextUpdateUow).
 *
 * Everything that may refuse a call (the open-session, ended-session, to_session and task checks; the target-session
 * check of a pin) runs in the route BEFORE a unit opens, so a refused call writes nothing. Inside `unitOfWork.run`
 * there are only the row writes and the op_events append, which `run` performs as the LAST statement. The unit is
 * strict: an append failure rolls the row changes back and the call rejects.
 *
 * A call that changed nothing (an activity whose session ended before the insert; clearing a pin that is not there)
 * throws a sentinel inside the unit: the unit rolls back, no event is appended, and the call resolves as today.
 *
 * With no CallContext the call cannot name who did it: it is counted and runs on the process pool, as before.
 * Event data carries ids and the activity kind only, never activity_data, a detail or a note.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import { ActivityRepo } from './session/infra/db/ActivityRepo.js';
import { SessionRepo } from './session/infra/db/SessionRepo.js';
import { SessionPinRepo, type SessionPin } from './session/infra/db/SessionPinRepo.js';
import type { CallContext } from '../identity/callContext.js';

export const SESSION_ACTIVITY_OP_ID = 'session_activity';
export const SESSION_PIN_OP_ID = 'session_pin';

const withoutCall: Record<string, number> = { [SESSION_ACTIVITY_OP_ID]: 0, [SESSION_PIN_OP_ID]: 0 };

/** How many calls of `opId` arrived with no CallContext and took the pre-unit-of-work path since process start. */
export function sessionOpWithoutCallCount(opId: typeof SESSION_ACTIVITY_OP_ID | typeof SESSION_PIN_OP_ID): number {
  return withoutCall[opId] ?? 0;
}

/** Thrown inside the unit when the call changed nothing: no event is owed, the unit rolls back. */
class SessionOpWroteNothing extends Error {
  constructor() {
    super('session op changed nothing');
  }
}

export interface SessionActivityWrite {
  sessionId: string;
  projectId: string;
  kind: string;
  toSessionId: string | null;
  /** The activity_data jsonb. Stored on the row; never copied into the event. */
  data: Record<string, unknown>;
}

/** Insert the activity and recount the session in one unit with the op_events row. Resolves null when nothing was written. */
export async function runSessionActivity(
  pool: Pool,
  w: SessionActivityWrite,
  call: CallContext | undefined,
): Promise<{ id: number; occurredAt: Date } | null> {
  const write = async (q: Queryable) => {
    const row = await ActivityRepo.insertLinked(
      { sessionId: w.sessionId, kind: w.kind, toSessionId: w.toSessionId, data: w.data }, q);
    if (!row) return null;
    await SessionRepo.updateActivityCount(w.sessionId, q);
    return row;
  };
  if (!call) {
    withoutCall[SESSION_ACTIVITY_OP_ID] += 1;
    const row = await ActivityRepo.insertLinked(
      { sessionId: w.sessionId, kind: w.kind, toSessionId: w.toSessionId, data: w.data });
    if (row) await SessionRepo.updateActivityCount(w.sessionId);
    return row;
  }
  try {
    return await runUnitOfWork(
      { opId: SESSION_ACTIVITY_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, w.sessionId) },
      async (handle) => {
        const row = await write(handle);
        if (!row) throw new SessionOpWroteNothing();
        return {
          result: row,
          event: { targetType: null, targetId: null, projectId: w.projectId, data: { kind: w.kind, activity_id: row.id } },
        };
      },
      { pool },
    );
  } catch (error) {
    if (error instanceof SessionOpWroteNothing) return null;
    throw error;
  }
}

export type SessionPinWrite =
  | { action: 'set'; actor: string; sessionId: string }
  | { action: 'clear'; actor: string };

/**
 * Set (upsert) or clear the actor's pin in one unit with the op_events row. A set resolves the pin; a clear resolves
 * whether a pin was removed. Clearing with no pin throws the sentinel: no event, resolves false.
 */
export async function runSessionPin(pool: Pool, w: SessionPinWrite, call: CallContext | undefined): Promise<SessionPin | boolean> {
  if (!call) {
    withoutCall[SESSION_PIN_OP_ID] += 1;
    return w.action === 'set' ? SessionPinRepo.setPin(w.actor, w.sessionId) : SessionPinRepo.clearPin(w.actor);
  }
  try {
    return await runUnitOfWork(
      {
        opId: SESSION_PIN_OP_ID, effect: 'write', mode: 'strict',
        who: whoFromCall(call, w.action === 'set' ? w.sessionId : null),
      },
      async (handle) => {
        if (w.action === 'set') {
          const pin = await SessionPinRepo.setPin(w.actor, w.sessionId, handle);
          return {
            result: pin as SessionPin | boolean,
            event: { targetType: null, targetId: null, projectId: null, data: { pinned: true, session_id: w.sessionId } },
          };
        }
        const removed = await SessionPinRepo.removePin(w.actor, handle);
        if (removed === null) throw new SessionOpWroteNothing();
        return {
          result: true as SessionPin | boolean,
          event: { targetType: null, targetId: null, projectId: null, data: { pinned: false, session_id: removed } },
        };
      },
      { pool },
    );
  } catch (error) {
    if (error instanceof SessionOpWroteNothing) return false;
    throw error;
  }
}
