/**
 * contextUpdateUow — runs a context_update's UPDATE and its op_events row as one unit of work (mirrors
 * archiveUow / taskUpdateUow).
 *
 * handlers/context.ts does all preparation before a unit opens (tag validation, the SET clause, the connection-scoped
 * session lookup here) and everything slow or remote after it commits (declared limbs, the content-hash stamp, the
 * re-embed), so no connection is held and no transaction is open while the embedder runs: an embedder failure never
 * fails the edit.
 *
 * Inside `unitOfWork.run` there is exactly the UPDATE and the op_events append, which `run` performs as the LAST
 * statement. The unit is strict: an append failure rolls the row change back and the call rejects. An UPDATE that
 * matched no row (unknown id, a context in another project) changed nothing, so it appends no event: the unit rolls
 * back and the call resolves `undefined`.
 *
 * With no CallContext the call cannot name who did it: it is counted and runs on the process pool, as before.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import type { ArchiveCall } from './archiveUow.js';

/** The op_events `op_id` of a context edit. */
export const CONTEXT_UPDATE_OP_ID = 'context_update';

/** The edited-field names an event may carry (names only, never a value). */
export const CONTEXT_UPDATE_FIELDS = Object.freeze(['content', 'tags', 'metadata', 'relevanceScore'] as const);
export type ContextUpdateField = (typeof CONTEXT_UPDATE_FIELDS)[number];

/** The edited-field names of a request, in the order CONTEXT_UPDATE_FIELDS lists them (`tags` = the validated set, if given). */
export function editedFieldsOf(request: { content?: unknown; metadata?: unknown; relevanceScore?: unknown }, tags: unknown): ContextUpdateField[] {
  const given: Record<ContextUpdateField, unknown> = { content: request.content, tags, metadata: request.metadata, relevanceScore: request.relevanceScore };
  return CONTEXT_UPDATE_FIELDS.filter((f) => given[f] !== undefined);
}

let withoutCall = 0;

/** How many context_update calls arrived with no CallContext and took the pre-unit-of-work path since process start. */
export function contextUpdateWithoutCallCount(): number {
  return withoutCall;
}

/** Thrown inside the unit when the UPDATE matched no row: nothing changed, so no event is owed. */
class ContextUpdateWroteNothing extends Error {
  constructor() {
    super('context update matched no row');
  }
}

/**
 * Run `write` (the UPDATE ... RETURNING, which resolves the rows it changed) and its op_events row in one strict
 * transaction when `updateCall` is present; on the pool, counted, when it is not. Resolves `undefined` when no row
 * was changed, with nothing written.
 */
export async function runContextUpdateWrite<R extends { id: string; project_id: string }>(
  pool: Pool,
  fields: ContextUpdateField[],
  updateCall: ArchiveCall | undefined,
  write: (q: Queryable) => Promise<R | undefined>,
): Promise<R | undefined> {
  if (!updateCall) {
    withoutCall += 1;
    return write(pool);
  }
  const { call, connectionId } = updateCall;
  // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
  const { SessionTracker } = await import('./session/SessionTracker.js');
  const sessionId = await SessionTracker.getActiveSession(connectionId, { actor: call.actor });
  try {
    return await runUnitOfWork(
      { opId: CONTEXT_UPDATE_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, sessionId) },
      async (handle) => {
        const row = await write(handle);
        if (!row) throw new ContextUpdateWroteNothing();
        return {
          result: row,
          // Ids and the edited field NAMES only — never a content, tag or metadata value.
          event: { targetType: 'context', targetId: row.id, projectId: row.project_id, data: { fields: fields.join(',') } },
        };
      },
      { pool },
    );
  } catch (error) {
    if (error instanceof ContextUpdateWroteNothing) return undefined;
    throw error;
  }
}
