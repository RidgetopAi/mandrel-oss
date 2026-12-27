/**
 * TASK PRIORITY RANK + TASK TYPE CANONICALISATION — the single definition.
 *
 * THE DEFECT. `tasks.priority` was ordered by two hand-copied `CASE priority ...` blocks that
 * had drifted (a value without an arm sorted BELOW `low`, or last). One ordered list lives HERE;
 * every ORDER BY over priority builds its CASE from it via {@link taskPriorityRankCaseSql}.
 *
 * The rank itself is declared once in @mandrel/contracts (packages/contracts/src/taskPriority.ts)
 * and re-exported here; `taskPriorityRank.contract.test.ts` fails if any other
 * `CASE <priority>` mapping appears in either package.
 */

import { z } from 'zod';
import {
  TASK_TYPES,
  TASK_PRIORITY_TIERS,
  TASK_PRIORITY_UNKNOWN_RANK,
  TASK_PRIORITY_RANK,
  taskPriorityRankCaseSql,
} from '@mandrel/contracts';

/** Canonical task priorities, most urgent first — what the `tasks_priority_check` constraint admits. */
export const TASK_PRIORITIES: ReadonlyArray<string> = Object.freeze(['low', 'medium', 'high', 'urgent']);

/**
 * Canonical task types — what the `tasks_type_check` constraint admits. Declared once in
 * @mandrel/contracts (packages/contracts/src/taskTypes.ts) and re-exported under this name.
 */
export { TASK_TYPES };

export { TASK_PRIORITY_TIERS, TASK_PRIORITY_UNKNOWN_RANK, TASK_PRIORITY_RANK, taskPriorityRankCaseSql };

export function taskPriorityRank(priority: string | null | undefined): number {
  return (priority != null && TASK_PRIORITY_RANK[priority]) || TASK_PRIORITY_UNKNOWN_RANK;
}

/**
 * Drifted task-type spellings coerced at the write edge. The schema keeps ACCEPTING both
 * spellings (no client breaks); the stored/returned value is the canonical one. The values
 * stored are held to {@link TASK_TYPES} by the `tasks_type_check` constraint.
 */
export const TASK_TYPE_CANONICAL: Readonly<Record<string, string>> = Object.freeze({
  bugfix: 'bug',
  documentation: 'docs',
});

export function canonicalTaskType<T extends string | undefined>(type: T): T {
  if (type === undefined) return type;
  return (TASK_TYPE_CANONICAL[type as string] ?? type) as T;
}

/**
 * The task-type enum the tool validator uses, in advertised order: each canonical type
 * followed by the spellings that coerce to it ({@link TASK_TYPE_CANONICAL}).
 */
export const taskTypeEnum = z.enum(
  TASK_TYPES.flatMap((canonical) => [
    canonical,
    ...Object.keys(TASK_TYPE_CANONICAL).filter((alias) => TASK_TYPE_CANONICAL[alias] === canonical),
  ]) as [string, ...string[]],
);
