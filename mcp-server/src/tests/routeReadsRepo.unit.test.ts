/**
 * tasksRepo / decisionsRepo — DB-free SQL pin for the five reads task_claim, task_update and
 * decision_update make. Each runs on a recording Queryable; the SQL text (whitespace runs
 * collapsed to one space) and the parameter array are asserted against committed literals
 * equal to the statements as they stood in the route files, with a distinct value in every
 * parameter position. A missing row returns undefined.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  readTaskPunchProbe,
  readTaskStageAndPunchProbe,
  readTaskStatusAndStage,
  readTaskTags,
} from '../repos/tasksRepo.js';
import { readDecisionWorkedOnBefore } from '../repos/decisionsRepo.js';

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

const TASK_ID = 'task-id-AAA';
const KEY = 'punch-key-BBB';

describe('route reads — compiled SQL', () => {
  it('readTaskPunchProbe', async () => {
    const { q, calls } = recorder();
    await readTaskPunchProbe(q, TASK_ID, KEY);
    expect(calls).toEqual([{
      text: 'SELECT (metadata ? $2) AS is_punch FROM tasks WHERE id = $1',
      values: [TASK_ID, KEY],
    }]);
  });

  it('readTaskStageAndPunchProbe', async () => {
    const { q, calls } = recorder();
    await readTaskStageAndPunchProbe(q, TASK_ID, KEY);
    expect(calls).toEqual([{
      text: 'SELECT stage, (metadata ? $2) AS is_punch FROM tasks WHERE id = $1',
      values: [TASK_ID, KEY],
    }]);
  });

  it('readTaskStatusAndStage', async () => {
    const { q, calls } = recorder();
    await readTaskStatusAndStage(q, TASK_ID);
    expect(calls).toEqual([{ text: 'SELECT status, stage FROM tasks WHERE id = $1', values: [TASK_ID] }]);
  });

  it('readTaskTags', async () => {
    const { q, calls } = recorder();
    await readTaskTags(q, TASK_ID);
    expect(calls).toEqual([{ text: 'SELECT tags FROM tasks WHERE id = $1', values: [TASK_ID] }]);
  });

  it('readDecisionWorkedOnBefore', async () => {
    const { q, calls } = recorder();
    await readDecisionWorkedOnBefore(q, 'decision-id-CCC');
    expect(calls).toEqual([{
      text: 'SELECT status, outcome_status, answer_status FROM technical_decisions WHERE id = $1',
      values: ['decision-id-CCC'],
    }]);
  });
});

describe('route reads — row handling', () => {
  it('return undefined when no row matches', async () => {
    const { q } = recorder([]);
    expect(await readTaskPunchProbe(q, TASK_ID, KEY)).toBeUndefined();
    expect(await readTaskStageAndPunchProbe(q, TASK_ID, KEY)).toBeUndefined();
    expect(await readTaskStatusAndStage(q, TASK_ID)).toBeUndefined();
    expect(await readTaskTags(q, TASK_ID)).toBeUndefined();
    expect(await readDecisionWorkedOnBefore(q, 'd')).toBeUndefined();
  });

  it('return the first row', async () => {
    const { q } = recorder([{ is_punch: true }, { is_punch: false }]);
    expect(await readTaskPunchProbe(q, TASK_ID, KEY)).toEqual({ is_punch: true });
  });
});
