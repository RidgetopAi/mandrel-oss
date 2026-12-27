/**
 * The op effect table: what each Mandrel op does to persistent state.
 *
 * ONE declaration. mcp-server's OP_REGISTRY reads `effect` from here (no registry entry
 * writes its own), and the Command backend and frontend import it instead of parsing
 * opRegistry.ts off disk. See mcp-server/src/config/opRegistry.ts for how a value is
 * derived (by tracing the handler, never from the op's name).
 *
 *   'read'          persists nothing of its own.
 *   'write'         persists data.
 *   'scope-switch'  persists the caller's interactive project slot (project_switch only).
 */
export const OP_EFFECT_KINDS = ['read', 'write', 'scope-switch'] as const;

export type OpEffect = (typeof OP_EFFECT_KINDS)[number];

export const OP_EFFECTS = Object.freeze({
  mandrel_ping: 'read',
  mandrel_status: 'read',
  mandrel_help: 'read',
  mandrel_explain: 'read',
  mandrel_examples: 'read',
  mandrel_contract: 'read',
  mandrel_feedback: 'write',
  session_start: 'write',
  session_end: 'write',
  session_status: 'read',
  session_heartbeat: 'write',
  session_activity: 'write',
  session_git_push: 'write',
  session_list: 'read',
  session_get: 'read',
  session_pin: 'write',
  context_store: 'write',
  context_search: 'read',
  context_get_recent: 'read',
  context_update: 'write',
  context_stats: 'read',
  context_artifact: 'read',
  context_delete: 'write',
  context_restore: 'write',
  context_bulk_delete: 'write',
  project_list: 'read',
  project_create: 'write',
  project_update: 'write',
  project_delete: 'write',
  project_switch: 'scope-switch',
  project_current: 'read',
  project_info: 'read',
  project_briefing: 'read',
  project_move_record: 'write',
  decision_record: 'write',
  decision_search: 'read',
  decision_get: 'read',
  decision_update: 'write',
  decision_answer: 'write',
  decision_discuss: 'write',
  decision_stats: 'read',
  decision_delete: 'write',
  decision_restore: 'write',
  task_create: 'write',
  task_list: 'read',
  task_update: 'write',
  task_details: 'read',
  task_bulk_update: 'write',
  task_progress_summary: 'read',
  task_delete: 'write',
  task_restore: 'write',
  cancel_task: 'write',
  attachment_put: 'write',
  attachment_get: 'read',
  attachment_delete: 'write',
  task_claim: 'write',
  task_renew: 'write',
  task_release: 'write',
  smart_search: 'read',
  get_recommendations: 'read',
  project_insights: 'read',
  project_tags: 'read',
  link: 'write',
  unlink: 'write',
  get_links: 'read',
  recall_thread: 'read',
  branch_open: 'write',
  branch_current: 'read',
  branch_close: 'write',
  branch_history: 'read',
  branch_assign: 'write',
  branch_unassign: 'write',
  branch_pin: 'write',
  thread_set: 'write',
  thread_current: 'read',
  thread_clear: 'write',
} as const satisfies Record<string, OpEffect>);

/** Every op id (the keys of OP_EFFECTS). */
export type OpId = keyof typeof OP_EFFECTS;

/** The op ids whose effect is 'read'. */
export type ReadOpId = {
  [K in OpId]: (typeof OP_EFFECTS)[K] extends 'read' ? K : never;
}[OpId];

/** True only for an OWN key of OP_EFFECTS: 'toString' and other inherited names are not ops. */
export function isOpId(name: string): name is OpId {
  return Object.prototype.hasOwnProperty.call(OP_EFFECTS, name);
}

/**
 * The effect of an op. FAIL CLOSED: an unknown name is 'write', never 'read' — an
 * unrecognised name must take the restrictive branch.
 */
export function opEffectOf(name: string): OpEffect {
  return isOpId(name) ? OP_EFFECTS[name] : 'write';
}
