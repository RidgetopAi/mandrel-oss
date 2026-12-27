import { describe, test, expect } from 'vitest';
import * as contracts from '@mandrel/contracts';
import * as config from '../config/taskPriorityConfig.js';

describe('task priority rank (declared in @mandrel/contracts)', () => {
  test('tiers, unknown rank and rank map', () => {
    expect(contracts.TASK_PRIORITY_TIERS).toEqual([['urgent'], ['high'], ['medium'], ['low']]);
    expect(contracts.TASK_PRIORITY_UNKNOWN_RANK).toBe(0);
    expect(contracts.TASK_PRIORITY_RANK).toEqual({ urgent: 4, high: 3, medium: 2, low: 1 });
  });

  test('the CASE builder emits the literal text', () => {
    expect(contracts.taskPriorityRankCaseSql('t.priority')).toBe(
      "CASE t.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END",
    );
  });

  test('taskPriorityRank ranks known values and falls to 0', () => {
    const got = ['urgent', 'high', 'medium', 'low', 'critical', null].map((p) => config.taskPriorityRank(p));
    expect(got).toEqual([4, 3, 2, 1, 0, 0]);
  });

  test('taskPriorityConfig re-exports the very contracts objects', () => {
    expect(config.TASK_PRIORITY_TIERS).toBe(contracts.TASK_PRIORITY_TIERS);
    expect(config.TASK_PRIORITY_RANK).toBe(contracts.TASK_PRIORITY_RANK);
    expect(config.taskPriorityRankCaseSql).toBe(contracts.taskPriorityRankCaseSql);
  });
});
