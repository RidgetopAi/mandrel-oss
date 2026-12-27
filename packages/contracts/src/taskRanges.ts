/**
 * Task analytics ranges — the `range` window vocabulary of the Command task analytics reads,
 * declared once: token → window length in DAYS (`null` = unbounded "All", no `completed_at`
 * window). The Command backend's `parseRangeDays` and the Command frontend's range control
 * and analytics hooks all derive from this table, so a rename or removal fails type-check
 * instead of silently falling back to the unwindowed `all` at the backend.
 */
export const TASK_RANGE_DAYS = Object.freeze({
  '7d': 7,
  '30d': 30,
  '90d': 90,
  all: null,
} as const satisfies Record<string, number | null>);

export type TaskRangeValue = keyof typeof TASK_RANGE_DAYS;
