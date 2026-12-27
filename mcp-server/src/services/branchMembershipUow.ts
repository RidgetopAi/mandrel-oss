/**
 * branchMembershipUow — the `branch_assign` and `branch_unassign` writes, each run as one unit of
 * work (mirrors linkEdgeUow). The route resolves the record, the spine and the project first, so
 * the only things inside `unitOfWork.run` are the membership lock + write + move-log append (all
 * on the unit's own connection) and the op_events append, which `run` performs as the LAST
 * statement. The unit is strict: an append failure rolls the membership change and its move row
 * back and the call rejects.
 *
 * A no-op (`unchanged`, `absent`) or a refusal (self-membership, a foreign-project row) writes no
 * row and no event: the callback throws a sentinel, the unit rolls back, and the sentinel's
 * result is returned here — the same answer the call gave before.
 *
 * The event names the member record and the project; its data carries ids and the outcome only,
 * never the caller's reason text.
 */
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import {
  assignMembership,
  assignMembershipOn,
  removeMembership,
  removeMembershipOn,
  type AssignMembershipInput,
  type MembershipAssignResult,
  type MembershipRemoveResult,
  type RemoveMembershipInput,
} from './branchMembership.js';
import type { CallContext } from '../identity/callContext.js';

/** The op_events `op_id` of branch_assign / branch_unassign. */
export const BRANCH_ASSIGN_OP_ID = 'branch_assign';
export const BRANCH_UNASSIGN_OP_ID = 'branch_unassign';

let withoutCallCount = 0;

/** How many branch_assign / branch_unassign calls arrived with no CallContext and took the legacy path. */
export function branchMembershipWithoutCallCount(): number {
  return withoutCallCount;
}

/** Thrown inside the unit to roll it back when nothing was written; never leaves this file. */
class NothingWrittenSignal<T> extends Error {
  constructor(public readonly result: T) {
    super('branch membership: nothing written');
  }
}

/** Assign or move a record's branch. With no CallContext: the legacy own-transaction path, counted. */
export async function writeAssign(call: CallContext | undefined, input: AssignMembershipInput): Promise<MembershipAssignResult> {
  if (!call) {
    withoutCallCount += 1;
    return assignMembership(input);
  }
  try {
    return await runUnitOfWork(
      { opId: BRANCH_ASSIGN_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, null) },
      async (handle) => {
        const result = await assignMembershipOn(handle, input);
        if (!result.ok || result.outcome === 'unchanged') throw new NothingWrittenSignal(result);
        return {
          result,
          event: {
            targetType: memberTargetType(input.recordType),
            targetId: input.recordId,
            projectId: input.projectId,
            data: {
              spine_id: input.spineId,
              from_spine_id: result.previousSpineId,
              outcome: result.outcome,
            },
          },
        };
      }
    );
  } catch (e) {
    if (e instanceof NothingWrittenSignal) return e.result as MembershipAssignResult;
    throw e;
  }
}

/** Remove a record's branch membership. With no CallContext: the legacy own-transaction path, counted. */
export async function writeUnassign(
  call: CallContext | undefined,
  input: RemoveMembershipInput & { recordType: AssignMembershipInput['recordType'] }
): Promise<MembershipRemoveResult> {
  if (!call) {
    withoutCallCount += 1;
    return removeMembership(input);
  }
  try {
    return await runUnitOfWork(
      { opId: BRANCH_UNASSIGN_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, null) },
      async (handle) => {
        const result = await removeMembershipOn(handle, input);
        if (!result.ok || result.outcome !== 'unassigned') throw new NothingWrittenSignal(result);
        return {
          result,
          event: {
            targetType: memberTargetType(input.recordType),
            targetId: input.recordId,
            projectId: input.projectId,
            data: { previous_spine_id: result.previousSpineId },
          },
        };
      }
    );
  } catch (e) {
    if (e instanceof NothingWrittenSignal) return e.result as MembershipRemoveResult;
    throw e;
  }
}

/** The op_events target type of a member record (its own record type). */
function memberTargetType(t: AssignMembershipInput['recordType']): 'context' | 'decision' | 'task' {
  return t;
}
