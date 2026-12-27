/**
 * callWho — who did it, derived from the CallContext, for the op_events row of a unit of work.
 * Shared by every op that runs on the unit of work (context_store, decision_record, task_create,
 * project grants, task attachments), so there is one derivation and no copy to drift.
 */
import type { UnitOfWorkWho } from '../infra/db/unitOfWork.js';
import type { CallContext } from '../identity/callContext.js';

/**
 * Who did it, from the call. The principal id is null unless the principal resolved; delegated_by
 * is the instance principal when the backend acted for a human, else null.
 */
export function whoFromCall(call: CallContext, sessionId: string | null): UnitOfWorkWho {
  return {
    principalId: call.principal.status === 'resolved' ? call.principal.id : null,
    delegatedBy: call.delegatedBy?.id ?? null,
    credentialKind: call.credential.kind,
    credentialId: call.credential.id ?? null,
    actor: call.actor,
    connectionKey: call.connectionKey,
    sessionId,
    requestId: call.requestId,
    entry: call.entry,
  };
}

/** Who did it for a call that arrived with no CallContext: nothing is known, so every key is null. */
export const NO_CALL_WHO: UnitOfWorkWho = {
  principalId: null,
  delegatedBy: null,
  credentialKind: null,
  credentialId: null,
  actor: null,
  connectionKey: null,
  sessionId: null,
  requestId: null,
  entry: null,
};
