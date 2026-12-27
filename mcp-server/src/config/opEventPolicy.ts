/**
 * The op_events policy registry: for EVERY op whose effect in @mandrel/contracts OP_EFFECTS is not
 * 'read', whether a unit of work for that op ALWAYS appends an op_events row or appends one only on a
 * user-meaningful change.
 *
 *   'always'            the op's unit of work must return an event; a missing event is an append failure.
 *   'meaningful-change' the op's unit of work may return `event: null` when nothing user-meaningful
 *                       changed: no row is written and no commit-order lock is taken. Bookkeeping
 *                       (heartbeat timestamps, lease expiry, counters, updated_at) is not meaningful.
 *
 * `unitOfWork.run` refuses an op id this registry does not declare, before it opens a transaction.
 * The registry is a constant: it has no environment setting. A contract test holds it equal to the
 * non-read keys of OP_EFFECTS (an op with no entry, or an entry with no op, fails it).
 */
import type { OpId, ReadOpId } from '@mandrel/contracts';

export const OP_EVENT_POLICIES = ['always', 'meaningful-change'] as const;
export type OpEventPolicy = (typeof OP_EVENT_POLICIES)[number];

/** Every op id that is not a read: the ops that can write, so the ones that need a policy. */
export type PolicyOpId = Exclude<OpId, ReadOpId>;

export const OP_EVENT_POLICY = Object.freeze({
  session_start: 'always',
  session_end: 'always',
  session_heartbeat: 'meaningful-change',
  session_activity: 'always',
  session_git_push: 'always',
  mandrel_feedback: 'always',
  session_pin: 'always',
  context_store: 'always',
  context_update: 'always',
  context_delete: 'always',
  context_restore: 'always',
  context_bulk_delete: 'always',
  project_create: 'always',
  project_update: 'always',
  project_delete: 'always',
  project_switch: 'always',
  project_move_record: 'always',
  decision_record: 'always',
  decision_update: 'always',
  decision_answer: 'always',
  decision_discuss: 'always',
  decision_delete: 'always',
  decision_restore: 'always',
  task_create: 'always',
  task_update: 'always',
  task_bulk_update: 'always',
  task_delete: 'always',
  task_restore: 'always',
  cancel_task: 'always',
  attachment_put: 'always',
  attachment_delete: 'always',
  task_claim: 'always',
  task_renew: 'meaningful-change',
  task_release: 'always',
  link: 'always',
  unlink: 'always',
  branch_open: 'always',
  branch_close: 'always',
  branch_assign: 'always',
  branch_unassign: 'always',
  branch_pin: 'meaningful-change',
  thread_set: 'always',
  thread_clear: 'always',
} as const satisfies Record<PolicyOpId, OpEventPolicy>);

/** The declared policy of an op, or undefined when the registry does not declare it (own keys only). */
export function opEventPolicyOf(opId: string): OpEventPolicy | undefined {
  return Object.prototype.hasOwnProperty.call(OP_EVENT_POLICY, opId)
    ? OP_EVENT_POLICY[opId as PolicyOpId]
    : undefined;
}
