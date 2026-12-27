/**
 * contextStoreUow — runs the context INSERT and its op_events row as one unit of work
 * (W3.2 punch 13). The caller (handlers/context.ts storeContext) does ALL preparation before
 * this is called — validation, the embedder call, the 3-D coordinates — so nothing slow or
 * remote happens while a connection is held and a transaction is open. Everything else that follows
 * the store (positional and inferred edges, session activity, the belief hook) runs after this
 * returns, i.e. after COMMIT.
 *
 * Inside `unitOfWork.run` there is the INSERT (repos/contextsRepo.insertContext, through the
 * unit's own connection), then the tag and explicit-link edge mints (each in its own savepoint, so
 * a bad tag or link never fails the store), then the op_events append, which `run` performs as the
 * LAST statement. The unit always runs in strict mode: an append
 * failure rolls the context back and the store rejects.
 */
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import { db } from '../config/database.js';
import { insertContext, type InsertContextValues, type InsertedContextRow } from '../repos/contextsRepo.js';
import type { CallContext } from '../identity/callContext.js';

/** The op_events `op_id` of a context store. */
export const CONTEXT_STORE_OP_ID = 'context_store';

let withoutCallCount = 0;

/** How many context stores arrived with no CallContext and took the legacy path. */
export function contextStoreWithoutCallCount(): number {
  return withoutCallCount;
}

/** Count one store that had no CallContext (it runs the legacy path). */
export function recordContextStoreWithoutCall(): void {
  withoutCallCount += 1;
}

/**
 * What runs on the unit's connection right after the context INSERT and before the op_events
 * append: the edge mints (W3.3). It receives the unit's handle (so each mint can open its own
 * savepoint) and the new context's id. It must not throw for a bad edge: a mint that fails is
 * reported in its own result, and the context still commits.
 */
export type AfterInsert<T> = (handle: Queryable, contextId: string) => Promise<T>;

/** What the store returns: the inserted row, plus whatever `afterInsert` produced. */
export type ContextInsertResult<T> = { rows: InsertedContextRow[]; afterInsert: T | undefined };

/**
 * INSERT the context, run `afterInsert` on the same connection, and append its op_events row,
 * in one transaction; resolves with the inserted row.
 */
export async function insertContextOnUnitOfWork<T = undefined>(
  call: CallContext,
  values: InsertContextValues,
  afterInsert?: AfterInsert<T>
): Promise<ContextInsertResult<T>> {
  return runUnitOfWork(
    { opId: CONTEXT_STORE_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call, values.sessionId) },
    async (handle) => {
      const inserted = await insertContext(handle, values);
      const minted = afterInsert ? await afterInsert(handle, inserted.rows[0].id) : undefined;
      return {
        result: { rows: inserted.rows, afterInsert: minted },
        // Ids and short labels only — never the content.
        event: {
          targetType: 'context',
          targetId: inserted.rows[0].id,
          projectId: values.projectId,
          data: { context_type: values.contextType, embedded: values.embeddingVector !== null },
        },
      };
    }
  );
}

/**
 * The context INSERT for storeContext. With a CallContext the INSERT, the edge mints and the
 * op_events row share one strict transaction. With no CallContext the store cannot name who did
 * it: it is counted, INSERTs on the process pool, and the mints run on the pool after it (each
 * statement autocommits, as the legacy path always did).
 */
export async function insertContextRow<T = undefined>(
  call: CallContext | undefined,
  values: InsertContextValues,
  afterInsert?: AfterInsert<T>
): Promise<ContextInsertResult<T>> {
  if (call) return insertContextOnUnitOfWork(call, values, afterInsert);
  recordContextStoreWithoutCall();
  const inserted = await insertContext(db, values);
  const minted = afterInsert ? await afterInsert(db, inserted.rows[0].id) : undefined;
  return { rows: inserted.rows, afterInsert: minted };
}
