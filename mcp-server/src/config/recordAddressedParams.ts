/**
 * recordAddressedParams — which declared params of which ops carry a RECORD ID, and which id-named
 * params address no record. The authorize check reads it to ask about the project a named record
 * lives in (identity design 4.5, "ops addressed by record id"), because a full UUID reaches its row
 * wherever the row lives.
 *
 * Keyed '<op>.<param>'. A param named by the id pattern below must be in exactly one of the two lists;
 * recordAddressedParams.unit.test.ts walks every op to hold that. Static mapping, no env.
 */

/** The table family a record id names. `any` is contexts, technical decisions and tasks. */
export type RecordKind = 'context' | 'decision' | 'task' | 'attachment' | 'session' | 'any';

/** A fixed kind, or the kind named by a sibling arg of the same call (an unrecognised value reads as `any`). */
export type RecordParamKind = RecordKind | { kindFrom: string };

/** The param names that carry a record id: these names, and any name ending Id or Ids. */
export const RECORD_ID_PARAM_PATTERN = /^(id|anchor|spine|from|to|supersededBy)$|(Id|Ids)$/;

const DECISION_ID_OPS = ['decision_get', 'decision_update', 'decision_answer', 'decision_discuss', 'decision_delete', 'decision_restore'];
const TASK_ID_OPS = [
  'task_update', 'task_details', 'task_delete', 'task_restore', 'cancel_task', 'attachment_put',
  'task_claim', 'task_renew', 'task_release',
];
const ANY_ID_PARAMS = [
  'context_store.spine', 'context_artifact.id', 'project_briefing.spine', 'unlink.from', 'unlink.to',
  'get_links.id', 'recall_thread.anchor', 'branch_open.id', 'branch_history.id', 'branch_assign.id',
  'branch_assign.spine', 'branch_unassign.id', 'branch_pin.spineId',
];
const SESSION_ID_PARAMS = [
  'session_activity.toSessionId', 'session_git_push.sessionId', 'session_get.sessionId', 'session_pin.sessionId',
  'context_store.sessionId', 'context_search.sessionId',
];

const entries: Array<[string, RecordParamKind]> = [
  ['session_activity.taskId', 'task'],
  ['context_search.id', 'context'],
  ['context_update.contextId', 'context'],
  ['context_delete.contextId', 'context'],
  ['context_restore.contextId', 'context'],
  ['context_bulk_delete.contextIds', 'context'],
  ['project_move_record.recordId', { kindFrom: 'recordType' }],
  ['decision_update.supersededBy', 'decision'],
  ['task_create.parentTaskId', 'task'],
  ['attachment_get.attachmentId', 'attachment'],
  ['attachment_delete.attachmentId', 'attachment'],
  ['link.from', { kindFrom: 'fromType' }],
  ['link.to', { kindFrom: 'toType' }],
  ...ANY_ID_PARAMS.map((k): [string, RecordParamKind] => [k, 'any']),
  ...SESSION_ID_PARAMS.map((k): [string, RecordParamKind] => [k, 'session']),
  ...DECISION_ID_OPS.map((op): [string, RecordParamKind] => [`${op}.decisionId`, 'decision']),
  ...TASK_ID_OPS.map((op): [string, RecordParamKind] => [`${op}.taskId`, 'task']),
];

/** Every '<op>.<param>' that carries a record id, with the kind of record it names. */
export const RECORD_ADDRESSED_PARAMS: Readonly<Record<string, RecordParamKind>> = Object.freeze(Object.fromEntries(entries));

const CLAIM_ID_REASON =
  'a task claim token (claimId): it names the claim a worker holds on a task, never a row of contexts, ' +
  'technical_decisions, tasks, attachments or sessions';

/** Id-named params that address no record, each with the reason. */
export const NON_RECORD_ID_PARAMS: Readonly<Record<string, string>> = Object.freeze({
  'task_update.claimId': CLAIM_ID_REASON,
  'cancel_task.claimId': CLAIM_ID_REASON,
  'task_claim.claimId': CLAIM_ID_REASON,
  'task_renew.claimId': CLAIM_ID_REASON,
  'task_release.claimId': CLAIM_ID_REASON,
});

/** The ops' record-addressed params, as `[param, kind]`, for one op. */
export function recordAddressedParamsFor(op: string): Array<[string, RecordParamKind]> {
  const prefix = `${op}.`;
  return Object.entries(RECORD_ADDRESSED_PARAMS)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, kind]): [string, RecordParamKind] => [key.slice(prefix.length), kind]);
}
