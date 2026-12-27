/**
 * opEventsRepo — the sanctioned SQL home for the `op_events` table (W3.2 punch 6).
 * Built dark: its only caller is the unit-of-work module under infra/db.
 *
 * `append(q, event)` sends, in this order:
 *   1. (before ANY SQL) validation of the row-to-be with opEventRowSchema from @mandrel/contracts
 *      minus the three keys the database assigns (seq, event_id, occurred_at). This is where the
 *      "ids, who and when — never content" rule is enforced for every writer: unknown top-level
 *      keys, nested `data` and over-long `data` strings are refused;
 *   2. `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))` — the commit-order lock, held
 *      until the caller's COMMIT (see config/opEventsConfig.ts for why);
 *   3. one `INSERT INTO op_events … RETURNING *`, whose row is parsed with the full schema.
 *
 * Call it as the LAST statement of a transaction, so the lock is held for one insert and one
 * commit. `q` is REQUIRED and structural (a PoolClient or the unit-of-work handle); this module
 * reads no env.
 */
import type { QueryResult, QueryResultRow } from 'pg';
import { opEventRowSchema, type OpEventRow } from '@mandrel/contracts';
import { OP_EVENTS_COMMIT_ORDER_LOCK_NAME } from '../config/opEventsConfig.js';

/**
 * The structural slice of pg this repo needs: just the text form of `query`. A PoolClient, a Pool
 * and the unit-of-work handle all satisfy it. (Declared here, not imported from infra/db: the only
 * importer of this module is unitOfWork.ts, and the dependency must not point back.)
 */
export interface OpEventsQueryable {
  query<R extends QueryResultRow = any>(text: string, values?: any[]): Promise<QueryResult<R>>;
}

/** The row-to-be: an `op_events` row minus the keys the database assigns. */
const newOpEventSchema = opEventRowSchema.omit({ seq: true, event_id: true, occurred_at: true });
export type NewOpEvent = ReturnType<typeof newOpEventSchema.parse>;

const INSERT_SQL = `INSERT INTO op_events (
    op_id, effect, outcome, project_id, target_type, target_id,
    principal_id, delegated_by, credential_kind, credential_id,
    actor, connection_key, session_id, request_id, entry, data, schema_version
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
  RETURNING *`;

/** Validate, take the commit-order lock, insert; resolves with the stored row. */
export async function append(q: OpEventsQueryable, event: unknown): Promise<OpEventRow> {
  const e = newOpEventSchema.parse(event);
  await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [OP_EVENTS_COMMIT_ORDER_LOCK_NAME]);
  const res = await q.query(INSERT_SQL, [
    e.op_id, e.effect, e.outcome, e.project_id, e.target_type, e.target_id,
    e.principal_id, e.delegated_by, e.credential_kind, e.credential_id,
    e.actor, e.connection_key, e.session_id, e.request_id, e.entry,
    JSON.stringify(e.data), e.schema_version,
  ]);
  return opEventRowSchema.parse(res.rows[0]);
}
