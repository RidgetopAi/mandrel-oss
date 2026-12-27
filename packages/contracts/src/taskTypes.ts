/**
 * Task types — the one declaration every surface derives from (MCP server tool
 * validation, Command backend validation). The only other copy is the database CHECK
 * constraint `tasks_type_check`, which cannot import this file; the migration that added
 * the newest type is where it is kept in step.
 *
 * The order is the order the MCP server has always advertised.
 */
export const TASK_TYPES = [
  'feature',
  'bug',
  'refactor',
  'test',
  'review',
  'docs',
  'devops',
  'general',
] as const;

export type TaskType = (typeof TASK_TYPES)[number];
