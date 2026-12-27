/**
 * The op parameter table: the parameter names each Mandrel op declares.
 *
 * ONE declaration, beside OP_EFFECTS. These are the keys of each op's `humanDescriptions`
 * in the mcp-server operation registry (what `discover explain` prints, and the names the
 * server's strict input validation accepts). mcp-server's OP_REGISTRY checks every spec's
 * `humanDescriptions` key set against this table when it is built and refuses to load on a
 * difference, so the two cannot drift; the Command backend imports this table instead of
 * parsing the registry source off disk.
 *
 * The keys are exactly the op ids of OP_EFFECTS (pinned by an mcp-server unit test).
 */
import type { OpId } from './opEffects.js';

export const OP_PARAMS = Object.freeze({
  mandrel_ping: ['message'],
  mandrel_status: [],
  mandrel_help: [],
  mandrel_explain: ['toolName'],
  mandrel_examples: ['toolName'],
  mandrel_contract: [],
  mandrel_feedback: ['message', 'type', 'severity', 'page', 'username'],
  session_start: ['title', 'goal', 'project'],
  session_end: [],
  session_status: [],
  session_heartbeat: [],
  session_activity: ['kind', 'detail', 'toSessionId', 'taskId', 'onBehalfOf'],
  session_git_push: ['sessionId', 'projectId', 'branch', 'commits'],
  session_list: ['project', 'allProjects', 'actor', 'openOnly', 'limit', 'offset'],
  session_get: ['sessionId'],
  session_pin: ['action', 'sessionId'],
  context_store: [
    'content', 'type', 'tags', 'relevanceScore', 'metadata', 'links', 'mode', 'spine',
    'noAutoThread', 'projectId', 'sessionId',
  ],
  context_search: [
    'id', 'query', 'type', 'tags', 'limit', 'minSimilarity', 'offset', 'altitude', 'projectId',
    'sessionId', 'dateFrom', 'dateTo',
  ],
  context_get_recent: ['limit', 'altitude', 'projectId'],
  context_update: ['contextId', 'content', 'tags', 'metadata', 'relevanceScore', 'projectId'],
  context_stats: ['projectId', 'includeArchived'],
  context_artifact: ['id', 'recordType', 'index', 'observedSha256', 'observedHead', 'projectId'],
  context_delete: ['contextId', 'projectId'],
  context_restore: ['contextId', 'projectId'],
  context_bulk_delete: ['contextIds', 'projectId'],
  project_list: ['includeStats', 'includeArchived', 'limit', 'offset'],
  project_create: ['name', 'description', 'status', 'gitRepoUrl', 'rootDirectory', 'metadata'],
  project_update: [
    'project', 'name', 'description', 'status', 'gitRepoUrl', 'rootDirectory', 'metadata',
  ],
  project_delete: ['project', 'confirm'],
  project_switch: ['project'],
  project_current: [],
  project_info: ['project', 'includeArchived'],
  project_briefing: ['project', 'spine'],
  project_move_record: ['recordType', 'recordId', 'toProject'],
  decision_record: [
    'decisionType', 'title', 'description', 'rationale', 'impactLevel', 'alternativesConsidered',
    'problemStatement', 'successCriteria', 'implementationStatus', 'affectedComponents', 'tags',
    'answerStatus', 'question', 'options', 'deadline', 'links', 'projectId', 'metadata',
  ],
  decision_search: [
    'query', 'decisionType', 'status', 'outcomeStatus', 'implementationStatus', 'answerStatus',
    'impactLevel', 'component', 'tags', 'limit', 'offset', 'sortDirection', 'projectId',
    'includeOutcome',
  ],
  decision_get: ['decisionId', 'projectId'],
  decision_update: [
    'decisionId', 'status', 'outcomeStatus', 'outcomeNotes', 'lessonsLearned',
    'implementationStatus', 'successCriteria', 'problemStatement', 'supersededBy',
    'supersededReason', 'title', 'description', 'tags', 'metadata', 'answerStatus', 'question',
    'options', 'deadline', 'projectId',
  ],
  decision_answer: ['decisionId', 'option', 'note', 'projectId'],
  decision_discuss: ['decisionId', 'note', 'projectId'],
  decision_stats: ['projectId', 'includeArchived'],
  decision_delete: ['decisionId', 'projectId'],
  decision_restore: ['decisionId', 'projectId'],
  task_create: [
    'title', 'description', 'type', 'priority', 'status', 'assignedTo', 'createdBy',
    'dependencies', 'parentTaskId', 'links', 'tags', 'blockedOn', 'dueAt', 'projectId',
    'metadata', 'stage', 'punch',
  ],
  task_list: [
    'status', 'statuses', 'priority', 'phase', 'assignedTo', 'type', 'tags', 'limit', 'offset',
    'projectId', 'dueBefore', 'createdAfter', 'createdBefore', 'closedAfter', 'sort', 'stage',
  ],
  task_update: [
    'taskId', 'status', 'priority', 'type', 'assignedTo', 'progress', 'title', 'description',
    'tags', 'dependencies', 'blockedOn', 'dueAt', 'notes', 'metadata', 'claimId', 'force',
    'projectId', 'stage', 'punch',
  ],
  task_details: ['taskId', 'projectId'],
  task_bulk_update: [
    'task_ids', 'status', 'assignedTo', 'priority', 'metadata', 'notes', 'blockedOn', 'projectId',
    'stage', 'punch',
  ],
  task_progress_summary: ['groupBy', 'projectId', 'includeArchived'],
  task_delete: ['taskId', 'projectId'],
  task_restore: ['taskId', 'projectId'],
  cancel_task: ['taskId', 'projectId', 'claimId', 'force'],
  attachment_put: ['taskId', 'projectId', 'kind', 'filename', 'mime', 'bytes'],
  attachment_get: ['attachmentId', 'projectId'],
  attachment_delete: ['attachmentId', 'projectId'],
  task_claim: [
    'taskId', 'actor', 'allowedStatuses', 'expectedVersion', 'leaseSeconds', 'claimId',
    'projectId',
  ],
  task_renew: ['taskId', 'claimId', 'leaseSeconds', 'projectId'],
  task_release: ['taskId', 'claimId', 'projectId'],
  smart_search: ['query', 'includeTypes', 'limit', 'altitude', 'projectId'],
  get_recommendations: ['context', 'type', 'projectId'],
  project_insights: ['projectId', 'includeArchived'],
  project_tags: ['projectId', 'prefix', 'entities', 'includeArchived', 'limit'],
  link: ['from', 'fromType', 'to', 'toType', 'edgeType', 'metadata', 'projectId'],
  unlink: ['from', 'to', 'edgeType', 'projectId'],
  get_links: ['id', 'direction', 'edgeTypes', 'projectId'],
  recall_thread: ['anchor', 'altitude', 'edgeTypes', 'depth', 'maxNodes', 'minTrust', 'projectId'],
  branch_open: ['id', 'name', 'purpose', 'projectId'],
  branch_current: ['projectId'],
  branch_close: ['projectId'],
  branch_history: ['id', 'projectId', 'limit'],
  branch_assign: ['id', 'spine', 'reason', 'projectId'],
  branch_unassign: ['id', 'reason', 'projectId'],
  branch_pin: ['spineId', 'pinned', 'projectId', 'max'],
  thread_set: ['task', 'decision', 'replace', 'projectId'],
  thread_current: [],
  thread_clear: [],
} as const satisfies Record<OpId, readonly string[]>);

/** The declared parameter names of an op id, in declaration order. */
export type OpParams<K extends OpId = OpId> = (typeof OP_PARAMS)[K];
