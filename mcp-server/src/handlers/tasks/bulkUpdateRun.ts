/** task_bulk_update's orchestration: the three steps of bulkUpdate.ts, run on a unit of work when the call has a CallContext. */
import type { Pool } from 'pg';
import type { CallContext } from '../../identity/callContext.js';
import { runBulkUpdateUnit, recordTaskWriteWithoutCall, TASK_BULK_UPDATE_OP_ID } from '../../services/taskUpdateUow.js';
import { prepareBulkUpdate, writeBulkUpdate, finishBulkUpdate } from './bulkUpdate.js';
import type { BulkUpdateFields, BulkUpdateResult, BulkWritten } from './bulkUpdateTypes.js';

/**
 * task_bulk_update end to end. The gates run first, on the pool; the writes then run inside a unit of work with
 * the call's ONE op_events row when it carries a CallContext, on a pool connection otherwise (counted); the
 * follow-up runs after the writes have committed.
 */
export async function runBulkUpdate(
    pool: Pool,
    taskIds: string[],
    updates: BulkUpdateFields,
    connectionId?: string,
    actor?: string,
    call?: CallContext,
): Promise<BulkUpdateResult> {
    const prepared = await prepareBulkUpdate(pool, taskIds, updates, actor);
    let written: BulkWritten;
    if (call) {
        // The connection-scoped session lookup runs BEFORE the unit opens: it may touch the pool.
        const { SessionTracker } = await import('../../services/session/SessionTracker.js');
        const sessionId = await SessionTracker.getActiveSession(connectionId, { actor });
        written = await runBulkUpdateUnit(
            call, pool, sessionId,
            { status: prepared.updates.status ?? null, stage: prepared.updates.stage ?? null },
            (q) => writeBulkUpdate(q, taskIds, prepared.updates, actor),
        );
    } else {
        recordTaskWriteWithoutCall(TASK_BULK_UPDATE_OP_ID);
        const client = await pool.connect();
        try {
            written = await writeBulkUpdate(client, taskIds, prepared.updates, actor);
        } finally {
            client.release();
        }
    }
    return finishBulkUpdate(pool, taskIds, prepared, written, connectionId, actor);
}
