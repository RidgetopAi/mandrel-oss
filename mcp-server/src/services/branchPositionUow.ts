/**
 * branchPositionUow — the `branch_open` and `branch_close` writes (and their `thread_set` /
 * `thread_clear` aliases), each run as one unit of work. The route resolves the project, the
 * session keys, the spine and (for a charter) stores the charter first; the only things inside
 * `unitOfWork.run` are the name claim (when a name was given), the position read and open (or the
 * position close), all on the unit's own connection, and the op_events append, which `run`
 * performs as the LAST statement. The unit is strict: an append failure rolls the name and
 * position writes back and the call rejects.
 *
 * A call that changed nothing writes no event: a name held by another branch (the claim is
 * 'taken') and a close with nothing open both throw a sentinel, the unit rolls back, and the
 * sentinel's answer is returned here.
 *
 * An alias passes its own op id, so the event's `op_id` is the alias's and a call never writes
 * two events. With no CallContext the call takes the legacy pool path, writes no event, and is
 * counted.
 */
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import { claimBranchName, claimBranchNameOn, lookupBranchName, type BranchNameRow, type ClaimResult } from './branchNames.js';
import {
  closePositionAny,
  openPositionAny,
  readPositionAny,
  type BranchPosition,
  type SpineType,
} from './branchPosition.js';
import type { CallContext } from '../identity/callContext.js';

/** The op ids an open unit may carry: the tool's own and its deprecated alias's. */
export type BranchOpenOpId = 'branch_open' | 'thread_set';
/** The op ids a close unit may carry: the tool's own and its deprecated alias's. */
export type BranchCloseOpId = 'branch_close' | 'thread_clear';

/** Savepoint around the name claim: a lost race (unique violation) must not poison the unit. */
const NAME_CLAIM_SAVEPOINT = 'branch_name_claim';
/** Postgres unique_violation. */
const UNIQUE_VIOLATION = '23505';

let withoutCallCount = 0;

/** How many branch_open / branch_close / thread_set / thread_clear calls arrived with no CallContext and took the legacy path. */
export function branchPositionWithoutCallCount(): number {
  return withoutCallCount;
}

/** Thrown inside the unit to roll it back when nothing was written; never leaves this file. */
class NothingWrittenSignal<T> extends Error {
  constructor(public readonly result: T) {
    super('branch position: nothing written');
  }
}

export interface BranchOpenInput {
  projectId: string;
  keys: readonly string[];
  spineId: string;
  spineType: SpineType;
  /** The name to claim for the spine, when the call named one. */
  name?: string;
  /** True when the call started a new branch (a charter was stored). */
  started: boolean;
}

/** A name claim that did not lose: named, renamed or unchanged; null when the call named nothing. */
export type OpenedClaim = Exclude<ClaimResult, { outcome: 'taken' }> | null;

export type BranchOpenResult =
  | {
      status: 'opened';
      position: BranchPosition;
      previous: BranchPosition | null;
      claim: OpenedClaim;
    }
  | { status: 'taken'; holder: BranchNameRow };

/** The outcome label of the event: started a new branch, moved off another spine, or opened. */
function openOutcome(started: boolean, previous: BranchPosition | null, position: BranchPosition): 'started' | 'moved' | 'opened' {
  if (started) return 'started';
  return previous && previous.spineId !== position.spineId ? 'moved' : 'opened';
}

/** Claim the name (if any) and open the position. With no CallContext: the legacy pool path, counted. */
export async function writeOpen(
  call: CallContext | undefined,
  opId: BranchOpenOpId,
  input: BranchOpenInput
): Promise<BranchOpenResult> {
  if (!call) {
    withoutCallCount += 1;
    let claim: OpenedClaim = null;
    if (input.name !== undefined) {
      const claimed = await claimBranchName(input.projectId, input.spineId, input.spineType, input.name);
      if (claimed.outcome === 'taken') return { status: 'taken', holder: claimed.holder };
      claim = claimed;
    }
    const previous = await readPositionAny(input.projectId, input.keys);
    const position = await openPositionAny(input);
    return { status: 'opened', position, previous, claim };
  }
  try {
    return await runUnitOfWork(
      { opId, effect: 'write', mode: 'strict', who: whoFromCall(call, null) },
      async (handle) => {
        let claim: OpenedClaim = null;
        if (input.name !== undefined) {
          const name = input.name;
          const attempt = await handle.attempt(NAME_CLAIM_SAVEPOINT, (h) =>
            claimBranchNameOn(h, input.projectId, input.spineId, input.spineType, name)
          );
          if (!attempt.ok) {
            if ((attempt.error as { code?: string })?.code === UNIQUE_VIOLATION) {
              // Lost a race to a concurrent claim: the constraint held. Re-read who won.
              const holder = await lookupBranchName(input.projectId, name, handle);
              if (holder && holder.spineId !== input.spineId) {
                throw new NothingWrittenSignal<BranchOpenResult>({ status: 'taken', holder });
              }
            }
            throw attempt.error;
          }
          if (attempt.value.outcome === 'taken') {
            throw new NothingWrittenSignal<BranchOpenResult>({ status: 'taken', holder: attempt.value.holder });
          }
          claim = attempt.value;
        }
        const previous = await readPositionAny(input.projectId, input.keys, handle);
        const position = await openPositionAny(input, handle);
        return {
          result: { status: 'opened', position, previous, claim } as BranchOpenResult,
          event: {
            targetType: input.spineType,
            targetId: input.spineId,
            projectId: input.projectId,
            data: { outcome: openOutcome(input.started, previous, position), named: input.name !== undefined },
          },
        };
      }
    );
  } catch (e) {
    if (e instanceof NothingWrittenSignal) return e.result as BranchOpenResult;
    throw e;
  }
}

/** Close the caller's position under every key. With no CallContext: the legacy pool path, counted. */
export async function writeClose(
  call: CallContext | undefined,
  opId: BranchCloseOpId,
  projectId: string | null,
  keys: readonly string[]
): Promise<BranchPosition | null> {
  if (!call) {
    withoutCallCount += 1;
    return projectId ? closePositionAny(projectId, keys) : null;
  }
  if (!projectId) return null;
  try {
    return await runUnitOfWork(
      { opId, effect: 'write', mode: 'strict', who: whoFromCall(call, null) },
      async (handle) => {
        const closed = await closePositionAny(projectId, keys, handle);
        if (!closed) throw new NothingWrittenSignal<null>(null);
        return {
          result: closed as BranchPosition | null,
          event: {
            targetType: closed.spineType,
            targetId: closed.spineId,
            projectId,
            data: { spine_type: closed.spineType },
          },
        };
      }
    );
  } catch (e) {
    if (e instanceof NothingWrittenSignal) return null;
    throw e;
  }
}
