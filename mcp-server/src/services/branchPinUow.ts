/**
 * branchPinUow — runs `branch_pin`: pins or unpins one branch for the call's principal in one project,
 * in ONE strict transaction with the op_events row. Pin writes of one user in one project are
 * serialised by an advisory lock, so the cap cannot be raced.
 *
 * A call that changes nothing (an idempotent re-pin, an unpin of a pin that is not there, a spine that
 * is not pinnable, a pin past the cap) writes no row and no event.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import { principalIdOf } from './feedbackUow.js';
import {
  countUserPins, deletePin, insertPin, isPinnableSpine, lockUserPins, pinExists,
} from '../repos/branchPinsRepo.js';
import type { BranchPinOutcome } from '../config/branchPinConfig.js';
import type { CallContext } from '../identity/callContext.js';

const BRANCH_PIN_OP_ID = 'branch_pin';

export async function runBranchPin(
  pool: Pool,
  spineId: string,
  projectId: string,
  pinned: boolean,
  cap: number,
  call: CallContext | undefined,
): Promise<BranchPinOutcome> {
  const userId = principalIdOf(call);
  return runUnitOfWork(
    { opId: BRANCH_PIN_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call as CallContext, null) },
    async (handle) => {
      const changed = (outcome: BranchPinOutcome) => ({
        result: outcome,
        event: { targetType: null, targetId: null, projectId, data: { spineId, pinned } },
      });
      const unchanged = (outcome: BranchPinOutcome) => ({ result: outcome, event: null });

      if (!pinned) {
        await lockUserPins(handle, userId, projectId);
        return (await deletePin(handle, userId, projectId, spineId)) ? changed('unpinned') : unchanged('absent');
      }
      if (!(await isPinnableSpine(handle, spineId, projectId))) return unchanged('not_found');
      await lockUserPins(handle, userId, projectId);
      if (await pinExists(handle, userId, projectId, spineId)) return unchanged('pinned');
      if ((await countUserPins(handle, userId, projectId)) >= cap) return unchanged('limit');
      await insertPin(handle, userId, projectId, spineId);
      return changed('pinned');
    },
    { pool },
  );
}
