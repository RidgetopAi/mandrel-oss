/**
 * taskClaimRepo — pins every task-claim statement to the text it had in the service before the
 * extraction (whitespace runs collapsed to one space) and the exact parameter array each
 * function sends. DB-free: a recording Queryable stands in for the pool.
 */
import { describe, test, expect } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  claimTask,
  insertClaimEvent,
  listClaimEvents,
  probeTask,
  pruneClaimEvents,
  releaseClaim,
  renewClaim,
} from '../repos/taskClaimRepo.js';

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

function recorder() {
  const calls: Array<{ text: string; values: unknown[] | undefined }> = [];
  const q: Queryable = {
    async query(text: any, values?: any[]) {
      calls.push({ text: collapse(String(text)), values });
      return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] } as any;
    },
  };
  return { q, calls };
}

const SQL = {
  CLAIM:
    'UPDATE tasks SET claim_id = CASE WHEN claim_id = $7::uuid AND claim_expires_at > now() THEN claim_id ELSE $3::uuid END, claim_actor = $4, claim_expires_at = now() + ($5::int || \' seconds\')::interval, status = \'in_progress\', assigned_to = $4, started_at = COALESCE(started_at, now()) WHERE id = $1::uuid AND project_id = $2::uuid AND archived_at IS NULL AND ( status = ANY($6::text[]) OR (claim_id = $7::uuid AND claim_expires_at > now() AND status = ANY($9::text[])) ) AND ( claim_id IS NULL OR claim_expires_at <= now() OR (claim_id = $7::uuid AND claim_expires_at > now()) ) AND ($8::int IS NULL OR version = $8::int) RETURNING id::text AS id, version, claim_id::text AS claim_id, claim_actor, claim_expires_at, status',
  RENEW:
    'UPDATE tasks SET claim_expires_at = now() + ($4::int || \' seconds\')::interval WHERE id = $1::uuid AND project_id = $2::uuid AND archived_at IS NULL AND claim_id = $3::uuid AND claim_expires_at > now() RETURNING id::text AS id, version, claim_id::text AS claim_id, claim_actor, claim_expires_at, status',
  RELEASE:
    'UPDATE tasks SET claim_id = NULL, claim_actor = NULL, claim_expires_at = NULL, stage = CASE WHEN stage = $4 AND jsonb_typeof(metadata -> $6) = \'object\' THEN $5 ELSE stage END WHERE id = $1::uuid AND project_id = $2::uuid AND claim_id = $3::uuid RETURNING id::text AS id, version, claim_actor, status, stage',
  PROBE:
    'SELECT id::text AS id, project_id::text AS project_id, status, version, assigned_to, claim_id::text AS claim_id, claim_actor, claim_expires_at, archived_at, (claim_id IS NOT NULL AND claim_expires_at > now()) AS claim_live FROM tasks WHERE id = $1::uuid',
  EVENT_INSERT:
    'INSERT INTO task_claim_events (task_id, project_id, event_type, outcome, actor, claim_id, previous_claim_id, old_version, new_version, reason, lease_seconds, expires_at, metadata) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $7::uuid, $8, $9, $10, $11, $12, $13::jsonb) RETURNING id::text AS id',
  LIST:
    'SELECT id::text AS id, task_id::text AS task_id, event_type, outcome, actor, claim_id::text AS claim_id, previous_claim_id::text AS previous_claim_id, old_version, new_version, reason, lease_seconds, expires_at, metadata, occurred_at FROM task_claim_events WHERE task_id = $1::uuid ORDER BY occurred_at DESC, id DESC LIMIT $2',
  PRUNE:
    'DELETE FROM task_claim_events WHERE occurred_at < now() - ($1::int || \' days\')::interval',
};

describe('taskClaimRepo statements and parameters', () => {
  test('claimTask: the claim statement with nine parameters in order', async () => {
    const { q, calls } = recorder();
    await claimTask(q, {
      taskId: 't', projectId: 'p', freshClaimId: 'f', actor: 'a', leaseSeconds: 60,
      allowedStatuses: ['todo'], presentedClaimId: 'c', expectedVersion: 3, reentryStatuses: ['in_progress'],
    });
    expect(calls).toEqual([{
      text: SQL.CLAIM,
      values: ['t', 'p', 'f', 'a', 60, ['todo'], 'c', 3, ['in_progress']],
    }]);
  });

  test('renewClaim: id, project, claim id, lease', async () => {
    const { q, calls } = recorder();
    await renewClaim(q, { taskId: 't', projectId: 'p', claimId: 'c', leaseSeconds: 90 });
    expect(calls).toEqual([{ text: SQL.RENEW, values: ['t', 'p', 'c', 90] }]);
  });

  test('releaseClaim: six parameters in order', async () => {
    const { q, calls } = recorder();
    await releaseClaim(q, {
      taskId: 't', projectId: 'p', claimId: 'c', resetFromStage: 'claimed', resetToStage: 'ready', punchMetadataKey: 'punch',
    });
    expect(calls).toEqual([{ text: SQL.RELEASE, values: ['t', 'p', 'c', 'claimed', 'ready', 'punch'] }]);
  });

  test('probeTask: task id only', async () => {
    const { q, calls } = recorder();
    await probeTask(q, 't');
    expect(calls).toEqual([{ text: SQL.PROBE, values: ['t'] }]);
  });

  test('insertClaimEvent: the 13-element array passes through untouched', async () => {
    const { q, calls } = recorder();
    const params = ['t', 'p', 'e', 'o', 'a', 'c', 'pc', 1, 2, 'r', 30, 'x', '{}'];
    await insertClaimEvent(q, params);
    expect(calls).toEqual([{ text: SQL.EVENT_INSERT, values: params }]);
  });

  test('listClaimEvents: task id and limit', async () => {
    const { q, calls } = recorder();
    await listClaimEvents(q, 't', 50);
    expect(calls).toEqual([{ text: SQL.LIST, values: ['t', 50] }]);
  });

  test('pruneClaimEvents: days', async () => {
    const { q, calls } = recorder();
    await pruneClaimEvents(q, 30);
    expect(calls).toEqual([{ text: SQL.PRUNE, values: [30] }]);
  });
});
