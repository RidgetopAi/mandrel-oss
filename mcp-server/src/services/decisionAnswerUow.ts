/**
 * decisionAnswerUow — runs decision_answer's and decision_discuss's guarded UPDATE and its op_events row as one unit
 * of work (mirrors contextUpdateUow / decisionUpdateUow).
 *
 * handlers/decisions.ts does all preparation before a unit opens (the read, the already-decided and unknown-option
 * refusals, the connection-scoped session lookup here) and the declared limbs and the activity event after it commits.
 *
 * Inside `unitOfWork.run` there is exactly the guarded UPDATE and the op_events append, which `run` performs as the
 * LAST statement. The unit is strict: an append failure rolls the row change back and the call rejects. A guarded
 * UPDATE that matched no row (a concurrent answer won the race) changed nothing, so it appends no event: the unit
 * rolls back and the call resolves `undefined`.
 *
 * The event carries the new answer_status only — never the option, its label, the note or the alternatives.
 * With no CallContext the call cannot name who did it: it is counted and runs on the process pool, as before.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import type { ArchiveCall } from './archiveUow.js';

/** The two inbox ops that run here, with the answer_status each leaves the row in. */
export const DECISION_INBOX_OPS = Object.freeze({
  decision_answer: 'decided',
  decision_discuss: 'discussing',
} as const);
export type DecisionInboxOpId = keyof typeof DECISION_INBOX_OPS;

const withoutCall: Record<DecisionInboxOpId, number> = { decision_answer: 0, decision_discuss: 0 };

/** How many calls of `opId` arrived with no CallContext and took the pre-unit-of-work path since process start. */
export function decisionInboxWithoutCallCount(opId: DecisionInboxOpId): number {
  return withoutCall[opId];
}

/** Thrown inside the unit when the guarded UPDATE matched no row: nothing changed, so no event is owed. */
class DecisionInboxWroteNothing extends Error {
  constructor() {
    super('decision inbox update matched no row');
  }
}

/**
 * Run `write` (the guarded UPDATE ... RETURNING, resolving the rows it changed) and its op_events row in one strict
 * transaction when `inboxCall` is present; on the pool, counted, when it is not. Resolves `undefined` when no row
 * was changed, with nothing written.
 */
export async function runDecisionInboxWrite(
  pool: Pool,
  opId: DecisionInboxOpId,
  inboxCall: ArchiveCall | undefined,
  write: (q: Queryable) => Promise<{ rows: any[] }>,
): Promise<any | undefined> {
  if (!inboxCall) {
    withoutCall[opId] += 1;
    return (await write(pool)).rows[0];
  }
  const { call, connectionId } = inboxCall;
  // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
  const { SessionTracker } = await import('./session/SessionTracker.js');
  const sessionId = await SessionTracker.getActiveSession(connectionId, { actor: call.actor });
  try {
    return await runUnitOfWork(
      { opId, effect: 'write', mode: 'strict', who: whoFromCall(call, sessionId) },
      async (handle) => {
        const row = (await write(handle)).rows[0];
        if (!row) throw new DecisionInboxWroteNothing();
        return {
          result: row,
          event: {
            targetType: 'decision' as const,
            targetId: row.id as string,
            projectId: (row.project_id ?? null) as string | null,
            data: { answer_status: DECISION_INBOX_OPS[opId] },
          },
        };
      },
      { pool },
    );
  } catch (error) {
    if (error instanceof DecisionInboxWroteNothing) return undefined;
    throw error;
  }
}
