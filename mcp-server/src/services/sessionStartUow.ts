/**
 * sessionStartUow — runs the writes of a session start (the create-or-resume, the caller's details, and the
 * analytics session_start row of a created session) and exactly one op_events row as one unit of work (mirrors
 * sessionEndUow).
 *
 * Everything that reads or waits before a write runs BEFORE the unit, in SessionLifecycleService: the resolver's
 * lookup, the project resolution and the git head capture. Inside `unitOfWork.run` there are only the row writes
 * and the op_events append, which `run` performs as the LAST statement. The locked creators take their advisory
 * transaction lock on the unit's own transaction, so two concurrent starts for one actor serialize there and the
 * loser resumes the winner's session. The unit is strict: an append failure rolls the session row, the details and
 * the analytics row back, and the call rejects. The in-memory ActiveSessionStore is updated by the caller AFTER the
 * unit commits. The sessions the call ended first went through the session_end unit, one event each.
 *
 * With no CallContext the call cannot name who did it: it is counted and writes on the process pool, as before
 * (every lazy session creation by a content write arrives here). The event carries the outcome and a count only.
 */
import type { CallContext } from '../identity/callContext.js';
import { db } from '../config/database.js';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { readSessionProjectRows } from '../repos/sessionRouteReadsRepo.js';
import { whoFromCall } from './callWho.js';
import { SessionRepo, AnalyticsEventsRepo } from './session/infra/db/index.js';

/** The op_events `op_id` of a session start. */
export const SESSION_START_OP_ID = 'session_start';

let withoutCall = 0;

/** How many session starts arrived with no CallContext and took the pre-unit-of-work path since process start. */
export function sessionStartWithoutCallCount(): number {
  return withoutCall;
}

type ConnectionCreate = Parameters<typeof SessionRepo.createForConnectionLocked>[0];
type ActorCreate = Parameters<typeof SessionRepo.createForActorLocked>[0];

/** How the session comes to exist: an existing one the resolver found, or one of the three creates. */
export type SessionStartTarget =
  | { kind: 'resolved'; sessionId: string }
  | { kind: 'connection'; params: ConnectionCreate }
  | { kind: 'plain'; params: Parameters<typeof SessionRepo.create>[0] }
  | { kind: 'actor'; params: ActorCreate };

export interface SessionStartDetails {
  title?: string;
  description?: string;
  sessionGoal?: string;
  tags?: string[];
}

export interface SessionStartWrite {
  target: SessionStartTarget;
  /** The caller's title, description, goal and tags; written to a resumed row, and to a created one when `detailsOnCreate`. */
  details?: SessionStartDetails;
  /** True when the create's own INSERT does not carry the details (the actor create). */
  detailsOnCreate: boolean;
  /** The analytics session_start row, written only when this call created the row. */
  analytics: { projectId?: string | null; metadata: Record<string, unknown> };
  /** How many prior sessions this call ended before the unit (each through the session_end unit). */
  endedPrior: number;
}

export interface SessionStartResult {
  sessionId: string;
  /** True when this call inserted the row; false when it resumed an existing one (including losing a create race). */
  created: boolean;
}

const hasDetails = (d: SessionStartDetails | undefined): d is SessionStartDetails =>
  !!d && (d.title !== undefined || d.description !== undefined || d.sessionGoal !== undefined || (d.tags !== undefined && d.tags.length > 0));

/** The writes, in order. `q` is the unit's handle, or absent on the pre-unit-of-work path. */
async function writeStart(w: SessionStartWrite, q?: Queryable): Promise<SessionStartResult> {
  const t = w.target;
  let sessionId: string;
  let created = false;
  if (t.kind === 'resolved') sessionId = t.sessionId;
  else if (t.kind === 'connection') ({ sessionId, created } = await SessionRepo.createForConnectionLocked(t.params, q));
  else if (t.kind === 'actor') ({ sessionId, created } = await SessionRepo.createForActorLocked(t.params, q));
  else {
    await SessionRepo.create(t.params, q);
    sessionId = t.params.sessionId;
    created = true;
  }
  // A resumed row is reactivated, so an adopted row parked 'interrupted'/'dormant' is live for the caller.
  if (!created) await SessionRepo.reactivate(sessionId, q);
  const d = w.details;
  if (hasDetails(d) && (!created || w.detailsOnCreate)) {
    await SessionRepo.updateDetails(sessionId, d.title, d.description, d.sessionGoal, d.tags, q);
  }
  if (created) await AnalyticsEventsRepo.insertSessionEvent(sessionId, 'session_start', w.analytics.projectId, w.analytics.metadata, undefined, q);
  return { sessionId, created };
}

/** Create or resume the session; in one unit with the op_events row when `call` is present. */
export async function runSessionStartWrite(w: SessionStartWrite, call: CallContext | undefined): Promise<SessionStartResult> {
  if (!call) {
    withoutCall += 1;
    return writeStart(w);
  }
  // `who.sessionId` is read when the event is appended, after the callback: a resumed or race-adopted session is
  // known only once the writes ran, so it is filled in there.
  const who = whoFromCall(call, w.target.kind === 'resolved' ? w.target.sessionId : null);
  return runUnitOfWork(
    { opId: SESSION_START_OP_ID, effect: 'write', mode: 'strict', who },
    async (handle) => {
      const result = await writeStart(w, handle);
      who.sessionId = result.sessionId;
      const projectRows = await readSessionProjectRows(handle, result.sessionId);
      return {
        result,
        event: {
          targetType: null,
          targetId: null,
          projectId: projectRows[0]?.project_id ?? null,
          data: { outcome: result.created ? 'created' : 'resumed', ended_prior: w.endedPrior },
        },
      };
    },
    { pool: db },
  );
}
