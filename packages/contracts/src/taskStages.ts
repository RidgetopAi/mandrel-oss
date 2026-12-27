/**
 * Task stages — the seven punch-list stages, in punch-list order, declared once. The MCP
 * server's stage rules and validator, the Command backend's validation and OpenAPI schemas,
 * and the Command frontend's `TaskStage` all derive from this list. The only other copy is
 * the database CHECK constraint (migration 101), which cannot import this file.
 */
export const TASK_STAGES = [
  'draft',
  'ready',
  'claimed',
  'verifying',
  'evidence',
  'merged',
  'deployed',
] as const;

export type TaskStage = (typeof TASK_STAGES)[number];
