/**
 * taskClaimUow — runs the three claim ops (task_claim, task_renew, task_release) on the unit of work, at
 * READ COMMITTED: the isolation level is part of the claim contract (under REPEATABLE READ the loser of a race
 * gets a serialization error instead of a clean rowCount 0), so it is named here, once, and every claim op
 * passes it through `unitOfWork.run`.
 *
 * What a unit holds: the claim statement (or the renew / release statement), and for a won claim the
 * `task_claim_events` winner row, so a failed winner audit rolls the claim back. `run` appends the op_events
 * row as the LAST statement:
 *   - task_claim   won → one row (op_id task_claim, target the task). A lost / rejected claim changed nothing:
 *                  the body throws {@link ClaimWroteNothing}, the unit rolls back, no op_events row exists.
 *   - task_release released → one row (op_id task_release). A release that matched no row: same as a lost claim.
 *   - task_renew   a lease extension is bookkeeping ('meaningful-change' in the op_events policy registry):
 *                  the unit returns `event: null`, so no op_events row and no commit-order lock.
 * The loser's / renew's / release's best-effort `task_claim_events` rows are written by the service AFTER the
 * unit has ended, on the process pool, exactly as before.
 *
 * With no CallContext nothing is known of who did it: the unit still runs (the claim needs its transaction), and
 * its op_events row carries a null `who` (NO_CALL_WHO), as the other ops that take an optional call do.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable, type UnitOfWorkEvent } from '../infra/db/unitOfWork.js';
import { whoFromCall, NO_CALL_WHO } from './callWho.js';
import type { CallContext } from '../identity/callContext.js';

/** The isolation level of every claim unit (SPEC §6.3 condition 2). */
export const CLAIM_UNIT_ISOLATION = 'READ COMMITTED' as const;

export type ClaimOpId = 'task_claim' | 'task_renew' | 'task_release';

/** The call of a claim op: present only when the route context carries a CallContext. */
export interface ClaimUnitCall {
  call: CallContext;
  /** The connection the session lookup is scoped to, when the route has one. */
  connectionId?: string;
}

/** Thrown inside a claim / release unit that matched no row: nothing changed, so no event is owed. */
export class ClaimWroteNothing extends Error {
  constructor() {
    super('claim op matched no row');
  }
}

/** What a claim unit body returns: its result, and the op_events event (null only for a renew). */
export interface ClaimUnitOutcome<T> {
  result: T;
  event: UnitOfWorkEvent | null;
}

/**
 * Run `body` on one READ COMMITTED unit of `opId`. Resolves `{ done: true, value }`, or `{ done: false }`
 * when the body threw {@link ClaimWroteNothing} (the unit rolled back, nothing was written).
 */
export async function runClaimUnit<T>(
  opId: ClaimOpId,
  pool: Pool,
  unitCall: ClaimUnitCall | undefined,
  body: (q: Queryable) => Promise<ClaimUnitOutcome<T>>,
): Promise<{ done: true; value: T } | { done: false }> {
  let who = NO_CALL_WHO;
  if (unitCall) {
    // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
    const { SessionTracker } = await import('./session/SessionTracker.js');
    const sessionId = await SessionTracker.getActiveSession(unitCall.connectionId, { actor: unitCall.call.actor });
    who = whoFromCall(unitCall.call, sessionId);
  }
  try {
    const value = await runUnitOfWork(
      { opId, effect: 'write', mode: 'strict', who },
      async (handle) => body(handle),
      { pool, isolation: CLAIM_UNIT_ISOLATION },
    );
    return { done: true, value };
  } catch (error) {
    if (error instanceof ClaimWroteNothing) return { done: false };
    throw error;
  }
}

/** The claim call of a route: present only when the route context carries a CallContext. */
export function claimCallOf(context: { call?: CallContext; connectionId?: string } | undefined): ClaimUnitCall | undefined {
  return context?.call ? { call: context.call, connectionId: context.connectionId } : undefined;
}
