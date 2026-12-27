/**
 * @mandrel/contracts — the shared-contracts package (W3.1 P1: workspace skeleton).
 *
 * The plumbing (npm workspaces, the dual ESM/CJS build, the Docker contexts, the gate and
 * the OSS exporter) is proven by a version constant; real rules move in one at a time,
 * starting with the tag caps (`TAG_LIMITS`) the context types (`CONTEXT_TYPES`) and the task types (`TASK_TYPES`).
 */

/**
 * The contracts package's own revision. Consumers import it so a broken workspace link,
 * a stale build or a missing package fails type-check/build, not a user.
 */
export const CONTRACTS_VERSION = 'mandrel-contracts/1';

export { TAG_LIMITS } from './tagLimits.js';
export { CONTEXT_TYPES } from './contextTypes.js';
export type { ContextType } from './contextTypes.js';
export { TASK_TYPES } from './taskTypes.js';
export type { TaskType } from './taskTypes.js';
export { TASK_STAGES } from './taskStages.js';
export type { TaskStage } from './taskStages.js';
export { CONTEXT_BULK_DELETE_MAX_IDS } from './contextBulkLimits.js';
export { TASK_RANGE_DAYS } from './taskRanges.js';
export type { TaskRangeValue } from './taskRanges.js';
export { DECISION_STATUSES, OUTCOME_STATUSES } from './decisionStatuses.js';
export type { DecisionStatus, OutcomeStatus } from './decisionStatuses.js';
export { RECORD_HEADLINE_DEFAULTS, deriveRecordHeadline } from './recordHeadline.js';
export type { RecordHeadlineConfig, RecordHeadlineOptions } from './recordHeadline.js';
export {
  OP_EVENT_TARGET_TYPES,
  OP_EVENT_EFFECTS,
  OP_EVENT_OUTCOMES,
  OP_EVENT_SCHEMA_VERSION,
  OP_EVENT_DATA_MAX_STRING,
  opEventRowSchema,
} from './opEvents.js';
export type { OpEventTargetType, OpEventEffect, OpEventOutcome, OpEventRow } from './opEvents.js';
export {
  SSE_ENTITIES,
  SSE_OP_EVENT_NAME,
  OP_EVENTS_NOTIFY_CHANNEL,
  OP_EVENT_TARGET_ENTITY,
  sseOpFrameSchema,
  SSE_REPLAY_FRAME_TYPE,
  sseReplayFrameSchema,
} from './sseEvents.js';
export type { SseEntity, SseOpFrame, SseReplayFrame } from './sseEvents.js';
export { OP_EFFECT_KINDS, OP_EFFECTS, isOpId, opEffectOf } from './opEffects.js';
export type { OpEffect, OpId, ReadOpId } from './opEffects.js';
export {
  FEEDBACK_TYPES,
  FEEDBACK_SEVERITIES,
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_PAGE_MAX,
} from './feedbackLimits.js';
export type { FeedbackType, FeedbackSeverity } from './feedbackLimits.js';
export { OP_PARAMS } from './opParams.js';
export type { OpParams } from './opParams.js';
export {
  TRUST_BANDS,
  TRUST_DEFAULTS,
  BELIEF_EDGE_CREATED_BY,
  OUTCOME_OUT_EDGE_TYPES,
  freshnessFromAge,
  aggregateOutcome,
  mapDecisionOutcome,
  mapTaskOutcome,
  trustVerdict,
} from './trust.js';
export type {
  TrustBand,
  TrustConfig,
  OutcomeSample,
  TrustCoreSignals,
  TrustVerdict,
} from './trust.js';
export { ACTOR_ANONYMOUS, BUILTIN_ACTOR_KINDS, ACTOR_PREFIX_RULES, normalizeActor } from './actorRegistry.js';
export type { ActorKind } from './actorRegistry.js';
export { REF_PREFIX, REF_SLUG_PATTERN } from './refs.js';
export {
  RESOLVABLE_RECORD_TYPES,
  isResolvableRecordType,
  SHORT_ID_MIN_LENGTH,
  UUID_REGEX,
  isValidUuid,
  isFullUuid,
  normalizeShortId,
  SHORT_ID_SHAPE_REJECTIONS,
  shortIdShapeRejection,
  shortIdFloorFromEnv,
} from './recordIds.js';
export type { ResolvableRecordType, ShortIdShapeRejection } from './recordIds.js';
export { SESSION_LIVENESS_DEFAULTS, deriveSessionLiveness } from './sessionLiveness.js';
export type {
  SessionLiveness,
  SessionLivenessConfig,
  SessionLivenessInput,
  SessionLivenessResult,
} from './sessionLiveness.js';
export { DASHBOARD_SIGN_IN_PATH, DASHBOARD_SERVICE_ROLE, DASHBOARD_USERNAME_RULES } from './dashboardAuth.js';
export {
  API_TOKEN_PREFIX,
  API_TOKEN_ROLES,
  API_TOKEN_DEFAULT_ROLE,
  API_TOKEN_GOLDEN_VECTOR,
} from './apiTokens.js';
export type { ApiTokenRole } from './apiTokens.js';
export {
  TASK_PRIORITY_TIERS,
  TASK_PRIORITY_UNKNOWN_RANK,
  TASK_PRIORITY_RANK,
  taskPriorityRankCaseSql,
} from './taskPriority.js';
export { TASKS_ASSIGNED_TO, TASKS_TITLE, COLUMN_BACKED_LIMITS } from './fieldLimits.js';
export type { VarcharColumnShape } from './fieldLimits.js';
export { EMBEDDER_DEFAULTS, EMBEDDER_GEOMETRY, EMBEDDER_KEYS, isEmbedderKey } from './embedderGeometry.js';
export type { EmbedderGeometry, EmbedderKey } from './embedderGeometry.js';
export {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_KINDS,
  ATTACHMENT_DEFAULT_KIND,
  ATTACHMENT_ALLOWED_MIMES,
  ATTACHMENT_FILENAME_MAX_CHARS,
  ATTACHMENT_ERROR_CODES,
} from './taskAttachments.js';
export type { AttachmentKind, AttachmentMime } from './taskAttachments.js';
export type {
  ThreadRecordKind,
  ThreadStoryMarker,
  ThreadSpineTier,
  ThreadNode,
  ThreadEdge,
  ThreadSpineNode,
  ThreadStoryStep,
  ThreadWorkedHereChange,
  ThreadWorkedHereRecord,
  ThreadAnchor,
  ThreadGraph,
} from './treewalkerThread.js';
export type {
  TreewalkerTrunkEntry,
  TreewalkerTrunkTimeline,
  TreewalkerBranchMilestone,
  TreewalkerUnbranchedShare,
  TreewalkerBranchSummary,
  TreewalkerBranchListResult,
  WhyNode,
  WhyCauseGroup,
  WhySpawned,
  WhySeriesEntry,
  WhyBeforeEntry,
  WhyWalk,
  WhyResult,
} from './treewalkerMap.js';
export {
  authorize,
  roleReachesEveryProject,
  PROJECT_ACCESS_ALL_PROJECT_ROLES,
  PROJECT_MEMBER_ROLES,
  PROJECT_MEMBER_DEFAULT_ROLE,
  PROJECT_MEMBER_READ_ONLY_ROLE,
  PROJECT_INSTANCE_ADMIN_OPS,
} from './projectAccess.js';
export type {
  AuthorizeInput,
  AuthorizeDecision,
  AuthorizeReason,
  ProjectPrincipal,
  ProjectMembership,
  ProjectMemberRole,
} from './projectAccess.js';
