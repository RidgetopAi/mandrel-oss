/**
 * decisionUpdateUow — decision_update's writes, run as ONE unit of work: the generic UPDATE
 * and, when the call names a replacement or moves status out of 'superseded', the pointer and
 * edge writes, then exactly one op_events row (op_id decision_update, target the decision, data
 * { superseded, unsuperseded }). handlers/decisions.ts does all preparation before this is called
 * and runs the re-embed, the declared limbs and the activity event after it returns, i.e. after
 * COMMIT.
 *
 * Inside `unitOfWork.run` every statement goes through the unit's own handle, and the op_events
 * append is the LAST statement. The unit is strict: an append failure rolls the UPDATE, the
 * pointer and the edges back and the call rejects. A refused edge throws
 * SupersessionRefusedError, so nothing is written and no event is appended.
 *
 * With no CallContext the call cannot name who did it: it is counted and runs in the same unit
 * with an event that names nobody, because the pointer, the status and the edge must still commit
 * together.
 */
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall, NO_CALL_WHO } from './callWho.js';
import { supersedeDecisionOn, unsupersedeDecisionOn } from './decisionSupersession.js';
import type { CallContext } from '../identity/callContext.js';

/** The op_events `op_id` of a decision update. */
export const DECISION_UPDATE_OP_ID = 'decision_update';

let withoutCallCount = 0;

/** How many decision updates arrived with no CallContext and ran with an anonymous event. */
export function decisionUpdateWithoutCallCount(): number {
  return withoutCallCount;
}

export interface DecisionUpdateWrite {
  decisionId: string;
  /** The replacement named by this call; the pointer and the replacement -> replaced edge are written. */
  supersededBy?: string;
  /** This call moves status out of 'superseded': the pointer and the inbound decision supersedes edges are cleared. */
  movesOutOfSuperseded: boolean;
  /** The generic UPDATE ... RETURNING *, on the unit's handle. */
  applyGenericUpdate: (q: Queryable) => Promise<{ rows: any[] }>;
}

export interface DecisionUpdateOutcome {
  /** The row after every write of the unit. */
  row: any;
  /** The replacement -> replaced edge was newly minted. */
  supersessionEdgeCreated: boolean;
}

export async function writeDecisionUpdate(
  call: CallContext | undefined,
  w: DecisionUpdateWrite,
): Promise<DecisionUpdateOutcome> {
  if (!call) withoutCallCount += 1;
  return runUnitOfWork(
    {
      opId: DECISION_UPDATE_OP_ID,
      effect: 'write',
      mode: 'strict',
      who: call ? whoFromCall(call, null) : NO_CALL_WHO,
    },
    async (handle) => {
      const generic = await w.applyGenericUpdate(handle);
      let row = generic.rows[0];
      const projectId: string | null = row.project_id ?? null;
      let superseded = false;
      let unsuperseded = false;
      let supersessionEdgeCreated = false;
      if (w.supersededBy !== undefined) {
        const sup = await supersedeDecisionOn(handle, {
          decisionId: w.decisionId,
          replacementId: w.supersededBy,
          createdBy: 'auto:decision_update',
        });
        row = sup.decision;
        superseded = true;
        supersessionEdgeCreated = sup.edge.created;
      } else if (w.movesOutOfSuperseded) {
        const undone = await unsupersedeDecisionOn(handle, w.decisionId);
        if (undone.row) row = undone.row;
        unsuperseded = undone.row !== null || undone.edgesRemoved > 0;
      }
      return {
        result: { row, supersessionEdgeCreated },
        // Ids and short labels only — never the title, description or reason.
        event: {
          targetType: 'decision' as const,
          targetId: w.decisionId,
          projectId,
          data: { superseded, unsuperseded },
        },
      };
    },
  );
}
