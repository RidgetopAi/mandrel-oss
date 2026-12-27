/**
 * linkEdgeUow — the `link` and `unlink` tools' writes, each run as one unit of work (mirrors
 * decisionRecordUow). The route resolves every id first, so the only things inside
 * `unitOfWork.run` are the edge write (through the unit's own connection) and the op_events
 * append, which `run` performs as the LAST statement. The unit is strict: an append failure rolls
 * the edge back and the call rejects.
 *
 * A decision -> decision `supersedes` runs the pointer write and the edge on the unit's handle
 * (supersedeDecisionOn), so the pointer, the edge and the one op_events row commit together.
 *
 * A refusal (a backwards-in-time edge) and an InvalidEdgeError write nothing and no event: the
 * callback throws, the unit rolls back, and the refusal is turned back into a result here.
 */
import { db } from '../config/database.js';
import { run as runUnitOfWork, type UnitOfWorkWho } from '../infra/db/unitOfWork.js';
import { whoFromCall, NO_CALL_WHO } from './callWho.js';
import { mintEdge, unlinkEdge, type MintEdgeInput, type MintResult } from './links.js';
import { supersedeDecisionOn, SupersessionRefusedError } from './decisionSupersession.js';
import type { CallContext } from '../identity/callContext.js';
import type { EdgeMintVia } from '../config/edgeProvenanceConfig.js';

/** The op_events `op_id` of a link / an unlink. */
export const LINK_OP_ID = 'link';
export const UNLINK_OP_ID = 'unlink';

let withoutCallCount = 0;

/** How many link / unlink calls arrived with no CallContext and took the legacy path. */
export function linkWithoutCallCount(): number {
  return withoutCallCount;
}

/** Thrown inside the unit to roll it back when the edge was refused; never leaves this file. */
class EdgeRefusedSignal extends Error {
  constructor(public readonly reason: NonNullable<MintResult['refused']>) {
    super(`edge refused: ${reason}`);
  }
}

export interface LinkWrite {
  mint: MintEdgeInput & { via: EdgeMintVia };
  /** True for a decision -> decision `supersedes`: the pointer and the edge are written together. */
  supersession: boolean;
}

const isRefused = (e: unknown): NonNullable<MintResult['refused']> | null =>
  e instanceof EdgeRefusedSignal ? e.reason : e instanceof SupersessionRefusedError ? e.reason : null;

/**
 * Write the edge for `link`. Returns the MintResult, or `{ created: false, refused }` when the
 * edge was refused (nothing written, no event). InvalidEdgeError propagates to the route.
 */
export async function writeLink(call: CallContext | undefined, w: LinkWrite): Promise<MintResult> {
  // A plain edge with no CallContext stays on the process pool, counted. A supersession always
  // runs in a unit (the pointer and the edge must commit together); with no CallContext the
  // unit's event names nobody.
  if (!call) withoutCallCount += 1;
  if (!call && !w.supersession) return mintEdge(w.mint);
  const who: UnitOfWorkWho = call ? whoFromCall(call, null) : NO_CALL_WHO;
  try {
    return await runUnitOfWork(
      { opId: LINK_OP_ID, effect: 'write', mode: 'strict', who },
      async (handle) => {
        const result = w.supersession
          ? (
              await supersedeDecisionOn(handle, {
                decisionId: w.mint.toId,
                replacementId: w.mint.fromId,
                createdBy: w.mint.createdBy ?? 'link',
                via: w.mint.via,
                metadata: w.mint.metadata,
              })
            ).edge
          : await mintEdge(w.mint, handle);
        if (result.refused) throw new EdgeRefusedSignal(result.refused);
        return {
          result,
          // Ids and short labels only — never the metadata.
          event: {
            targetType: 'link' as const,
            targetId: result.edgeId ?? null,
            projectId: w.mint.projectId ?? null,
            data: {
              edge_type: w.mint.edgeType,
              from_type: w.mint.fromType,
              to_type: w.mint.toType,
              created: result.created,
              mint_via: result.mintVia ?? null,
            },
          },
        };
      }
    );
  } catch (e) {
    const reason = isRefused(e);
    if (reason) return { created: false, refused: reason };
    throw e;
  }
}

export interface UnlinkWrite {
  fromId: string;
  toId: string;
  edgeType: Parameters<typeof unlinkEdge>[0]['edgeType'];
  projectId: string | null;
}

/** Remove the edge for `unlink`. One event whether or not a row was removed (removed true / false). */
export async function writeUnlink(call: CallContext | undefined, w: UnlinkWrite): ReturnType<typeof unlinkEdge> {
  const input = { fromId: w.fromId, toId: w.toId, edgeType: w.edgeType };
  if (!call) {
    withoutCallCount += 1;
    return unlinkEdge(input, db);
  }
  return runUnitOfWork(
    { opId: UNLINK_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, null) },
    async (handle) => {
      const result = await unlinkEdge(input, handle);
      return {
        result,
        event: {
          targetType: 'link' as const,
          targetId: result.edgeId ?? null,
          projectId: w.projectId,
          data: {
            edge_type: w.edgeType,
            to_type: result.toType ?? null,
            removed: result.removed,
            mint_via: result.mintVia ?? null,
          },
        },
      };
    }
  );
}
