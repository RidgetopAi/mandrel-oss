/**
 * The Command backend's column-backed caps are the `@mandrel/contracts` declaration, not a
 * copy. No database needed (the live-schema assertion is `assignedToFieldLimit.db.test.ts`).
 */
import * as contracts from '@mandrel/contracts';
import { COLUMN_BACKED_LIMITS, TASKS_ASSIGNED_TO, TASKS_TITLE } from '../config/fieldLimits';

describe('config/fieldLimits column-backed caps', () => {
  it('declares exactly the two varchar columns, with max === length', () => {
    expect(
      COLUMN_BACKED_LIMITS.map((c) => [c.table, c.column, c.length, c.max]),
    ).toEqual([
      ['tasks', 'assigned_to', 200, 200],
      ['tasks', 'title', 500, 500],
    ]);
    for (const c of COLUMN_BACKED_LIMITS) {
      expect(c.why.length).toBeGreaterThan(0);
    }
  });

  it('re-exports the very objects @mandrel/contracts declares', () => {
    expect(COLUMN_BACKED_LIMITS).toBe(contracts.COLUMN_BACKED_LIMITS);
    expect(TASKS_ASSIGNED_TO).toBe(contracts.TASKS_ASSIGNED_TO);
    expect(TASKS_TITLE).toBe(contracts.TASKS_TITLE);
  });
});
