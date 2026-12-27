/**
 * The task priority rank — the board ORDER BY's single declaration. Do NOT write a
 * `CASE priority` mapping anywhere else; build it with {@link taskPriorityRankCaseSql}.
 */

/** Highest rank first. Members of one inner array share a rank. */
export const TASK_PRIORITY_TIERS: ReadonlyArray<ReadonlyArray<string>> = Object.freeze([
  Object.freeze(['urgent']),
  Object.freeze(['high']),
  Object.freeze(['medium']),
  Object.freeze(['low']),
]);

/** Rank for a value outside the vocabulary: below `low`, never above it. */
export const TASK_PRIORITY_UNKNOWN_RANK = 0;

/** priority -> numeric rank (bigger = more urgent). Lowest known tier is rank 1. */
export const TASK_PRIORITY_RANK: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(
    TASK_PRIORITY_TIERS.flatMap((names, i) =>
      names.map((n) => [n, TASK_PRIORITY_TIERS.length - i] as const),
    ),
  ),
);

/**
 * SQL numeric-rank expression for `column` (a trusted identifier, never user input).
 * Use as `ORDER BY ${taskPriorityRankCaseSql('priority')} DESC`.
 */
export function taskPriorityRankCaseSql(column: string): string {
  const arms = Object.entries(TASK_PRIORITY_RANK)
    .map(([name, rank]) => `WHEN '${name}' THEN ${rank}`)
    .join(' ');
  return `CASE ${column} ${arms} ELSE ${TASK_PRIORITY_UNKNOWN_RANK} END`;
}
