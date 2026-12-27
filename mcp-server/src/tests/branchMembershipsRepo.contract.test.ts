/**
 * branchMembershipsRepo — contract on the migrated lane database. Every repo function is
 * driven twice: with the process pool, and with a PoolClient inside an open transaction. Each
 * assertion compares against a literal expected value.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../config/database.js';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  appendMembershipMove,
  deleteMembership,
  insertDirectMembership,
  insertMembershipIfAbsent,
  isMemberOfSpine,
  lockMembership,
  readMembershipMoveRows,
  readMembershipOfRow,
  readStoredSpineId,
  updateMembershipSpine,
} from '../repos/branchMembershipsRepo.js';

const PROJECT_ID = '0b3f6a10-0000-4000-8000-00000000a001';
const SPINE_A = '0b3f6a10-0000-4000-8000-00000000b001';
const SPINE_B = '0b3f6a10-0000-4000-8000-00000000b002';
const TIP = '0b3f6a10-0000-4000-8000-00000000c001';

/** One fresh record id per mode, so the two passes never share a row. */
const MODES = [
  { label: 'pool', record: '0b3f6a10-0000-4000-8000-00000000d001', tx: false },
  { label: 'client inside an open transaction', record: '0b3f6a10-0000-4000-8000-00000000d002', tx: true },
] as const;

beforeAll(async () => {
  await db.query('DELETE FROM projects WHERE id = $1', [PROJECT_ID]);
  await db.query(`INSERT INTO projects (id, name, description) VALUES ($1, $2, 'branchMembershipsRepo contract')`, [
    PROJECT_ID,
    'bm-repo-contract-fixture',
  ]);
});

afterAll(async () => {
  // branch_memberships and branch_membership_moves cascade from the project.
  await db.query('DELETE FROM projects WHERE id = $1', [PROJECT_ID]);
});

describe.each(MODES)('branchMembershipsRepo on $label', ({ record, tx }) => {
  it('runs every function with the expected literal results', async () => {
    const client = await db.connect();
    try {
      const q: Queryable = tx ? client : db;
      if (tx) await client.query('BEGIN');

      // insert: the first write adds a row and returns the stored spine
      expect(
        await insertMembershipIfAbsent(q, {
          recordId: record, recordType: 'context', spineId: SPINE_A, spineType: 'task',
          attachedToId: TIP, attachedToType: 'context', source: 'recorded', projectId: PROJECT_ID,
        })
      ).toBe(SPINE_A);
      expect(await readMembershipOfRow(q, record)).toEqual({
        spine_id: SPINE_A, spine_type: 'task', attached_to_id: TIP, source: 'recorded',
      });

      // a second insert of the same record adds no row and overwrites nothing
      expect(
        await insertMembershipIfAbsent(q, {
          recordId: record, recordType: 'context', spineId: SPINE_B, spineType: 'decision',
          attachedToId: SPINE_B, attachedToType: 'decision', source: 'assigned', projectId: PROJECT_ID,
        })
      ).toBeNull();
      expect(await readStoredSpineId(q, record)).toBe(SPINE_A);
      expect(await readStoredSpineId(q, '0b3f6a10-0000-4000-8000-00000000ffff')).toBeNull();
      const count = await q.query(`SELECT count(*)::int AS n FROM branch_memberships WHERE record_id = $1`, [record]);
      expect(count.rows[0].n).toBe(1);

      // already-member probe
      expect(await isMemberOfSpine(q, record, SPINE_A)).toBe(true);
      expect(await isMemberOfSpine(q, record, SPINE_B)).toBe(false);

      // lock read
      expect(await lockMembership(q, record)).toEqual({ spine_id: SPINE_A, project_id: PROJECT_ID });
      expect(await lockMembership(q, '0b3f6a10-0000-4000-8000-00000000ffff')).toBeNull();

      // move UPDATE: spine, attached_to and source change; a foreign project matches no row
      expect(
        await updateMembershipSpine(q, {
          recordId: record, projectId: '0b3f6a10-0000-4000-8000-00000000a999',
          spineId: SPINE_B, spineType: 'decision', source: 'assigned',
        })
      ).toBe(0);
      expect(
        await updateMembershipSpine(q, {
          recordId: record, projectId: PROJECT_ID, spineId: SPINE_B, spineType: 'decision', source: 'assigned',
        })
      ).toBe(1);
      expect(await readMembershipOfRow(q, record)).toEqual({
        spine_id: SPINE_B, spine_type: 'decision', attached_to_id: SPINE_B, source: 'assigned',
      });
      expect(await isMemberOfSpine(q, record, SPINE_B)).toBe(true);

      // move-log append (move, then removal) and its ordered read
      await appendMembershipMove(q, {
        recordId: record, projectId: PROJECT_ID, fromSpineId: SPINE_A, toSpineId: SPINE_B,
        actor: 'repo-contract', reason: 'moved',
      });
      if (!tx) await new Promise((r) => setTimeout(r, 15));
      await appendMembershipMove(q, {
        recordId: record, projectId: PROJECT_ID, fromSpineId: SPINE_B, toSpineId: null,
        actor: 'repo-contract', reason: null,
      });
      const moves = await readMembershipMoveRows(q, record, PROJECT_ID, 10);
      expect(moves).toHaveLength(2);
      const byReason = (r: string | null) => moves.find((m) => m.reason === r)!;
      expect(byReason('moved')).toMatchObject({
        record_id: record, from_spine_id: SPINE_A, to_spine_id: SPINE_B, actor: 'repo-contract',
      });
      expect(byReason(null)).toMatchObject({
        record_id: record, from_spine_id: SPINE_B, to_spine_id: null, actor: 'repo-contract',
      });
      // pin explicit timestamps (the later-appended removal is made the oldest) so the ordered
      // read is checked against a literal order in both modes
      await q.query(`UPDATE branch_membership_moves SET moved_at = '2001-01-02T00:00:00Z' WHERE record_id = $1 AND reason = 'moved'`, [record]);
      await q.query(`UPDATE branch_membership_moves SET moved_at = '2001-01-01T00:00:00Z' WHERE record_id = $1 AND reason IS NULL`, [record]);
      const ordered = await readMembershipMoveRows(q, record, PROJECT_ID, 10);
      expect(ordered.map((m) => m.reason)).toEqual([null, 'moved']); // oldest first
      expect(await readMembershipMoveRows(q, record, PROJECT_ID, 1)).toHaveLength(1);
      expect(await readMembershipMoveRows(q, record, '0b3f6a10-0000-4000-8000-00000000a999', 10)).toEqual([]);

      // DELETE: rowCount 1, then 0
      expect(await deleteMembership(q, record, PROJECT_ID)).toBe(1);
      expect(await deleteMembership(q, record, PROJECT_ID)).toBe(0);
      expect(await readMembershipOfRow(q, record)).toBeNull();

      // direct-membership insert stores attached_to = the spine itself
      await insertDirectMembership(q, {
        recordId: record, recordType: 'task', spineId: SPINE_A, spineType: 'task',
        source: 'assigned', projectId: PROJECT_ID,
      });
      expect(await readMembershipOfRow(q, record)).toEqual({
        spine_id: SPINE_A, spine_type: 'task', attached_to_id: SPINE_A, source: 'assigned',
      });

      if (tx) await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    if (tx) {
      // the transaction rolled back: no row and no move remain
      expect(await readMembershipOfRow(db, record)).toBeNull();
      expect(await readMembershipMoveRows(db, record, PROJECT_ID, 10)).toEqual([]);
    }
  });
});
