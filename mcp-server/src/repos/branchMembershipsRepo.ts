/**
 * branchMembershipsRepo — the ONLY SQL home of the single-table statements on
 * `branch_memberships` and `branch_membership_moves`. Each statement is built with the Kysely
 * compiler (`kq`) and run with `runCompiled` on the caller's Queryable. Every function takes a
 * REQUIRED Queryable first (no default, so a unit of work cannot reach for the process pool by
 * accident) and reads no env.
 *
 * The services own every refusal, ordering and BEGIN / COMMIT / ROLLBACK; this module only
 * issues statements. The multi-table reads (member bands, summaries, open-branch checks)
 * stay in services/branchMembership.ts.
 */
import { sql } from 'kysely';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { kq, runCompiled } from '../infra/db/queryCompiler.js';

export interface MembershipInsert {
  recordId: string;
  recordType: string;
  spineId: string;
  spineType: string;
  attachedToId: string;
  attachedToType: string;
  source: string;
  projectId: string;
}

/** A membership row as the lock read returns it (uuids as text). */
export interface LockedMembership {
  spine_id: string;
  project_id: string;
}

export interface MembershipOfRow {
  spine_id: string;
  spine_type: string;
  attached_to_id: string;
  source: string;
}

export interface MembershipMoveRow {
  id: string;
  record_id: string;
  from_spine_id: string | null;
  to_spine_id: string | null;
  actor: string;
  moved_at: Date;
  reason: string | null;
}

export interface MembershipMoveAppend {
  recordId: string;
  projectId: string;
  /** The branch left, or null for a first assign. */
  fromSpineId: string | null;
  /** The branch joined, or null for a removal. */
  toSpineId: string | null;
  actor: string;
  reason: string | null;
}

/**
 * INSERT ... ON CONFLICT (record_id) DO NOTHING RETURNING spine_id. Returns the stored spine id
 * when a row was added, null when the record already had a membership (nothing is overwritten).
 */
export async function insertMembershipIfAbsent(
  q: Queryable,
  row: MembershipInsert
): Promise<string | null> {
  const r = await runCompiled<{ spine_id: string }>(
    q,
    kq
      .insertInto('branch_memberships')
      .values({
        record_id: row.recordId,
        record_type: row.recordType,
        spine_id: row.spineId,
        spine_type: row.spineType,
        attached_to_id: row.attachedToId,
        attached_to_type: row.attachedToType,
        source: row.source,
        project_id: row.projectId,
      })
      .onConflict((oc) => oc.column('record_id').doNothing())
      .returning(sql<string>`spine_id::text`.as('spine_id'))
  );
  return r.rows[0]?.spine_id ?? null;
}

/** The spine a record's stored membership names, or null when it has none. */
export async function readStoredSpineId(q: Queryable, recordId: string): Promise<string | null> {
  const r = await runCompiled<{ spine_id: string }>(
    q,
    kq
      .selectFrom('branch_memberships')
      .select(sql<string>`spine_id::text`.as('spine_id'))
      .where('record_id', '=', recordId)
  );
  return r.rows[0]?.spine_id ?? null;
}

/** One record's membership summary, or null when it is a member of nothing. */
export async function readMembershipOfRow(
  q: Queryable,
  recordId: string
): Promise<MembershipOfRow | null> {
  const r = await runCompiled<MembershipOfRow>(
    q,
    kq
      .selectFrom('branch_memberships')
      .select([
        sql<string>`spine_id::text`.as('spine_id'),
        'spine_type',
        sql<string>`attached_to_id::text`.as('attached_to_id'),
        'source',
      ])
      .where('record_id', '=', recordId)
  );
  return r.rows[0] ?? null;
}

/** SELECT ... FOR UPDATE: lock the record's membership row (if any) for the open transaction. */
export async function lockMembership(
  q: Queryable,
  recordId: string
): Promise<LockedMembership | null> {
  const r = await runCompiled<LockedMembership>(
    q,
    kq
      .selectFrom('branch_memberships')
      .select([sql<string>`spine_id::text`.as('spine_id'), sql<string>`project_id::text`.as('project_id')])
      .where('record_id', '=', recordId)
      .forUpdate()
  );
  return r.rows[0] ?? null;
}

/**
 * The MOVE: point the row at `spineId` (attached_to_* follows it) with `source`. created_at is
 * deliberately NOT in the SET list. Returns the affected row count.
 */
export async function updateMembershipSpine(
  q: Queryable,
  row: { recordId: string; projectId: string; spineId: string; spineType: string; source: string }
): Promise<number> {
  const r = await runCompiled(
    q,
    kq
      .updateTable('branch_memberships')
      .set({
        spine_id: row.spineId,
        spine_type: row.spineType,
        attached_to_id: row.spineId,
        attached_to_type: row.spineType,
        source: row.source,
      })
      .where('record_id', '=', row.recordId)
      .where('project_id', '=', row.projectId)
  );
  return r.rowCount ?? 0;
}

/** Plain INSERT of a direct-membership row (attached_to_* = the spine itself). */
export async function insertDirectMembership(
  q: Queryable,
  row: { recordId: string; recordType: string; spineId: string; spineType: string; source: string; projectId: string }
): Promise<void> {
  await runCompiled(
    q,
    kq.insertInto('branch_memberships').values({
      record_id: row.recordId,
      record_type: row.recordType,
      spine_id: row.spineId,
      spine_type: row.spineType,
      attached_to_id: row.spineId,
      attached_to_type: row.spineType,
      source: row.source,
      project_id: row.projectId,
    })
  );
}

/** DELETE the record's membership in its project. Returns the affected row count. */
export async function deleteMembership(
  q: Queryable,
  recordId: string,
  projectId: string
): Promise<number> {
  const r = await runCompiled(
    q,
    kq
      .deleteFrom('branch_memberships')
      .where('record_id', '=', recordId)
      .where('project_id', '=', projectId)
  );
  return r.rowCount ?? 0;
}

/** Append one row to the move log. A null end is a first assign (from) or a removal (to). */
export async function appendMembershipMove(q: Queryable, row: MembershipMoveAppend): Promise<void> {
  await runCompiled(
    q,
    kq.insertInto('branch_membership_moves').values({
      record_id: row.recordId,
      project_id: row.projectId,
      from_spine_id: row.fromSpineId,
      to_spine_id: row.toSpineId,
      actor: row.actor,
      reason: row.reason,
    })
  );
}

/** One record's move log, oldest first, project-scoped, at most `limit` rows. */
export async function readMembershipMoveRows(
  q: Queryable,
  recordId: string,
  projectId: string,
  limit: number
): Promise<MembershipMoveRow[]> {
  const r = await runCompiled<MembershipMoveRow>(
    q,
    kq
      .selectFrom('branch_membership_moves')
      .select([
        sql<string>`id::text`.as('id'),
        sql<string>`record_id::text`.as('record_id'),
        sql<string | null>`from_spine_id::text`.as('from_spine_id'),
        sql<string | null>`to_spine_id::text`.as('to_spine_id'),
        'actor',
        'moved_at',
        'reason',
      ])
      .where('record_id', '=', recordId)
      .where('project_id', '=', projectId)
      .orderBy('moved_at', 'asc')
      .orderBy('id', 'asc')
      .limit(limit)
  );
  return r.rows;
}

/** True iff the record already has a membership row naming `spineId`. */
export async function isMemberOfSpine(
  q: Queryable,
  recordId: string,
  spineId: string
): Promise<boolean> {
  const r = await runCompiled(
    q,
    kq
      .selectFrom('branch_memberships')
      .select(sql<number>`1`.as('one'))
      .where('record_id', '=', recordId)
      .where('spine_id', '=', spineId)
      .limit(1)
  );
  return r.rows.length > 0;
}
