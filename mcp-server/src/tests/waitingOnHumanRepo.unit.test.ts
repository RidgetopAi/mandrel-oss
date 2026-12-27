/**
 * waitingOnHumanRepo — DB-free SQL pin for the five statements of the waiting-on-a-human
 * briefing section. Each function runs on a recording Queryable; the SQL text (whitespace
 * runs collapsed to one space) and the parameter array are asserted against committed
 * literals equal to the statements as they stood in services/waitingOnHuman.ts, with a
 * DISTINCT value in every parameter position. Returned rows, counts and tags are asserted.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  countBlockedOnPopulated,
  countFallbackPrecision,
  listBlockedOnTasks,
  listFallbackTasks,
  listLiveTags,
} from '../repos/waitingOnHumanRepo.js';

interface Recorded { text: string; values: unknown[] | undefined }

function recorder(rows: any[] = []): { q: Queryable; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const q = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text: String(text).replace(/\s+/g, ' ').trim(), values });
      return { rows, rowCount: rows.length };
    },
  } as unknown as Queryable;
  return { q, calls };
}

const PROJECT = 'project-id-AAA';
const OPEN = ['open-status-BBB', 'open-status-CCC'];
const FALLBACK = ['fallback-status-DDD', 'fallback-status-EEE'];
const BLOCKED_ON = 'blocked-on-value-FFF';
const LIMIT = 4242;

const BLOCKED_LIST_TAIL =
  ' FROM tasks WHERE project_id = $1 AND archived_at IS NULL AND status = ANY($2) AND blocked_on = $3 ORDER BY created_at DESC, id DESC LIMIT $4';

describe('waitingOnHumanRepo — compiled SQL', () => {
  it('listBlockedOnTasks with due_at', async () => {
    const rows = [{ id: 'a' }, { id: 'b' }];
    const { q, calls } = recorder(rows);
    const out = await listBlockedOnTasks(q, PROJECT, OPEN, BLOCKED_ON, LIMIT, true);
    expect(calls).toEqual([{
      text: 'SELECT id, title, description, status, priority, created_at, blocked_on, due_at' + BLOCKED_LIST_TAIL,
      values: [PROJECT, OPEN, BLOCKED_ON, LIMIT],
    }]);
    expect(out).toBe(rows);
  });

  it('listBlockedOnTasks without due_at', async () => {
    const { q, calls } = recorder();
    await listBlockedOnTasks(q, PROJECT, OPEN, BLOCKED_ON, LIMIT, false);
    expect(calls).toEqual([{
      text: 'SELECT id, title, description, status, priority, created_at, blocked_on' + BLOCKED_LIST_TAIL,
      values: [PROJECT, OPEN, BLOCKED_ON, LIMIT],
    }]);
    expect(calls[0].text).not.toContain('due_at');
  });

  it('countBlockedOnPopulated', async () => {
    const { q, calls } = recorder([{ n: 7 }]);
    const n = await countBlockedOnPopulated(q, PROJECT);
    expect(calls).toEqual([{
      text: 'SELECT count(*)::int AS n FROM tasks WHERE project_id = $1 AND archived_at IS NULL AND blocked_on IS NOT NULL',
      values: [PROJECT],
    }]);
    expect(n).toBe(7);
  });

  it('listFallbackTasks', async () => {
    const rows = [{ id: 'x' }];
    const { q, calls } = recorder(rows);
    const out = await listFallbackTasks(q, PROJECT, FALLBACK, LIMIT);
    expect(calls).toEqual([{
      text: 'SELECT id, title, description, status, priority, created_at FROM tasks WHERE project_id = $1 AND archived_at IS NULL AND status = ANY($2) ORDER BY created_at DESC, id DESC LIMIT $3',
      values: [PROJECT, FALLBACK, LIMIT],
    }]);
    expect(calls[0].text).not.toContain('blocked_on');
    expect(calls[0].text).not.toContain('due_at');
    expect(out).toBe(rows);
  });

  it('countFallbackPrecision', async () => {
    const { q, calls } = recorder([{ fallback_population: 9, truly_human: 3 }]);
    const out = await countFallbackPrecision(q, PROJECT, OPEN, FALLBACK, BLOCKED_ON);
    expect(calls).toEqual([{
      text: 'SELECT count(*)::int AS fallback_population, count(*) FILTER (WHERE blocked_on = $4)::int AS truly_human FROM tasks WHERE project_id = $1 AND archived_at IS NULL AND status = ANY($2) AND status = ANY($3)',
      values: [PROJECT, OPEN, FALLBACK, BLOCKED_ON],
    }]);
    expect(out).toEqual({ fallback_population: 9, truly_human: 3 });
  });

  it('listLiveTags', async () => {
    const { q, calls } = recorder([{ tag: 'alpha' }, { tag: 'Beta' }]);
    const tags = await listLiveTags(q, PROJECT);
    expect(calls).toEqual([{
      text: 'SELECT DISTINCT tag FROM ( SELECT unnest(tags) AS tag FROM tasks WHERE project_id = $1 AND archived_at IS NULL UNION ALL SELECT unnest(tags) AS tag FROM technical_decisions WHERE project_id = $1 AND archived_at IS NULL ) t',
      values: [PROJECT],
    }]);
    expect(tags).toEqual(['alpha', 'Beta']);
  });
});
