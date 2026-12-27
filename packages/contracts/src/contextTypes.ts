/**
 * Context types — the one declaration every surface derives from (MCP server tool
 * validation, Command backend validation). The only other copy is the database CHECK
 * constraint `contexts_context_type_check`, which cannot import this file; the migration
 * that added the newest type is where it is kept in step.
 *
 * `note` is the generic capture type. `fact` is deliberately NOT a type: it is rejected,
 * never aliased, because a silent mislabel corrupts durable memory.
 */
export const CONTEXT_TYPES = [
  'code',
  'decision',
  'error',
  'discussion',
  'planning',
  'completion',
  'milestone',
  'reflections',
  'handoff',
  'lessons',
  'note',
  'report',
] as const;

export type ContextType = (typeof CONTEXT_TYPES)[number];
