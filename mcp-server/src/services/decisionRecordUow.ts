/**
 * decisionRecordUow — runs the decision INSERT and its op_events row as one unit of work
 * (mirrors contextStoreUow). handlers/decisions.ts recordDecision does ALL preparation before this
 * is called — validation, the duplicate check, tag normalisation, the session lookup, the embedder —
 * so nothing slow or remote happens while a connection is held and a transaction is open. Declared
 * limbs, session activity, tag-spelling warnings and every edge mint run after this returns, i.e.
 * after COMMIT.
 *
 * Inside `unitOfWork.run` there is exactly the INSERT (repos/decisionsRepo.insertDecision, through
 * the unit's own connection) and the op_events append, which `run` performs as the LAST statement.
 * The unit always runs in strict mode: an append failure rolls the decision back and the call rejects.
 */
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { db } from '../config/database.js';
import { insertDecision, type InsertDecisionValues } from '../repos/decisionsRepo.js';
import { whoFromCall } from './callWho.js';
import type { CallContext } from '../identity/callContext.js';

/** The op_events `op_id` of a decision record. */
export const DECISION_RECORD_OP_ID = 'decision_record';

let withoutCallCount = 0;

/** How many decision records arrived with no CallContext and took the legacy path. */
export function decisionRecordWithoutCallCount(): number {
  return withoutCallCount;
}

/**
 * The decision INSERT for recordDecision. With a CallContext the INSERT and its op_events row share one
 * strict transaction. With no CallContext the call cannot name who did it: it is counted and INSERTs on
 * the process pool.
 */
export async function insertDecisionRow(
  call: CallContext | undefined,
  embedColumn: string,
  values: InsertDecisionValues
): Promise<{ rows: any[] }> {
  if (!call) {
    withoutCallCount += 1;
    return insertDecision(db, embedColumn, values);
  }
  return runUnitOfWork(
    { opId: DECISION_RECORD_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, values.sessionId) },
    async (handle) => {
      const result = await insertDecision(handle, embedColumn, values);
      return {
        result,
        // Ids and short labels only — never the title, description or rationale.
        event: {
          targetType: 'decision',
          targetId: result.rows[0].id,
          projectId: values.projectId,
          data: { decision_type: values.decisionType, embedded: values.embeddingLiteral !== null },
        },
      };
    }
  );
}
