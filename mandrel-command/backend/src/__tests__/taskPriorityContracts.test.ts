import {
  TASK_PRIORITY_RANK,
  TASK_PRIORITY_UNKNOWN_RANK,
  taskPriorityRankCaseSql,
} from '@mandrel/contracts';

describe('task priority rank read from @mandrel/contracts', () => {
  it('rank map and unknown rank', () => {
    expect(TASK_PRIORITY_RANK).toEqual({ urgent: 4, high: 3, medium: 2, low: 1 });
    expect(TASK_PRIORITY_UNKNOWN_RANK).toBe(0);
  });

  it('CASE text is the literal', () => {
    expect(taskPriorityRankCaseSql('t.priority')).toBe(
      "CASE t.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END",
    );
  });
});
