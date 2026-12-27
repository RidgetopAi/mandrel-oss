import { attachmentSchemas } from '../taskAttachmentSchemas.js';
import { contextBulkSchemas } from '../contextBulkOps.js';
import { sessionGitPushSchemas } from '../sessionGitPushOps.js';
import { sideDoorSchemas } from '../sideDoorOps.js';
import { aidisSystemSchemas, mandrelSystemSchemas, sessionIdentitySchemas, sessionLifecycleSchemas, sessionPinSchema } from './systemSessionSchemas.js';
import { contextSchemas } from './contextSchemas.js';
import { projectSchemas } from './projectSchemas.js';
import { decisionSchemas } from './decisionSchemas.js';
import { taskSchemas } from './taskSchemas.js';
import { branchSchemas, linkSchemas, recallThreadSchemas, smartSearchSchemas, threadSchemas } from './searchGraphSchemas.js';

// Session Management Schemas - DELETED (2025-10-24)
// Session MCP tools removed - sessions now auto-manage via SessionTracker service
// REST API endpoints at /api/v2/sessions/* handle UI analytics needs

// Main validation schema registry
// EXPORTED so toolDefinitions.ts can DERIVE the model-facing inputSchema from the
// same zod schema that actually gates the request — making the two physically
// impossible to diverge (the 3-layer schema-drift class fix). See toolDefinitions.ts.
export const validationSchemas = {
  // System Health (with backward compatibility aliases)
  mandrel_ping: aidisSystemSchemas.ping,
  mandrel_status: aidisSystemSchemas.status,
  mandrel_help: aidisSystemSchemas.help,
  mandrel_explain: aidisSystemSchemas.explain,
  mandrel_examples: aidisSystemSchemas.explain, // Same schema as explain - takes toolName parameter
  mandrel_contract: mandrelSystemSchemas.contract,
  // Backward compatibility aliases
  aidis_ping: aidisSystemSchemas.ping,
  aidis_status: aidisSystemSchemas.status,
  aidis_help: aidisSystemSchemas.help,
  aidis_explain: aidisSystemSchemas.explain,
  aidis_examples: aidisSystemSchemas.explain,

  // Session Lifecycle (session-rework SR-2) — explicit user-controlled
  // start/end/status; connection-scoped via the route layer's X-Connection-ID.
  session_start: sessionLifecycleSchemas.start,
  session_end: sessionLifecycleSchemas.end,
  session_status: sessionLifecycleSchemas.status,
  // an earlier Task — owner proof-of-life; takes no params (resolves the caller's session).
  session_heartbeat: sessionLifecycleSchemas.heartbeat,
  session_activity: sessionLifecycleSchemas.activity,
  ...sessionGitPushSchemas,
  ...sideDoorSchemas,
  // Sessions Foundation Phase 2a — DB-persisted PIN (get/set/clear), actor-scoped.
  session_pin: sessionPinSchema,
  // Amp-orb eval W3 — the session IDENTITY read model (read-only).
  session_list: sessionIdentitySchemas.list,
  session_get: sessionIdentitySchemas.get,

  // Context Management
  context_store: contextSchemas.store,
  context_search: contextSchemas.search,
  context_get_recent: contextSchemas.get_recent,
  // CURATE (T1 item 4): edit a stored context (content / re-tag / metadata-merge / score).
  context_update: contextSchemas.update,
  context_stats: contextSchemas.stats,
  // ARTIFACT REFERENCES: resolve + fail-closed verify a record's references.
  context_artifact: contextSchemas.artifact,
  // Soft-delete / archive
  context_delete: contextSchemas.delete,
  context_restore: contextSchemas.restore,
  ...contextBulkSchemas,
  
  // Project Management
  project_create: projectSchemas.create,
  project_update: projectSchemas.update,
  project_delete: projectSchemas.delete,
  project_switch: projectSchemas.switch,
  project_info: projectSchemas.info,
  project_briefing: projectSchemas.briefing,
  project_move_record: projectSchemas.moveRecord,
  project_list: projectSchemas.list,
  project_current: projectSchemas.current,
  project_insights: projectSchemas.insights,
  project_tags: projectSchemas.tags,
  
  // Technical Decisions
  decision_record: decisionSchemas.record,
  decision_search: decisionSchemas.search,
  decision_get: decisionSchemas.get,
  decision_update: decisionSchemas.update,
  decision_stats: decisionSchemas.stats,
  // Soft-delete / archive
  decision_delete: decisionSchemas.delete,
  decision_restore: decisionSchemas.restore,
  // THE DECISION INBOX
  decision_answer: decisionSchemas.answer,
  decision_discuss: decisionSchemas.discuss,

  // Task Management
  task_create: taskSchemas.create,
  task_list: taskSchemas.list,
  task_update: taskSchemas.update,
  task_bulk_update: taskSchemas.bulk_update,
  task_details: taskSchemas.details,
  task_progress_summary: taskSchemas.progress_summary,
  // Soft-delete / archive
  task_delete: taskSchemas.delete,
  task_restore: taskSchemas.restore,
  ...attachmentSchemas,
  // Cancel convenience tool
  cancel_task: taskSchemas.cancel,
  // Atomic task claim — CAS acquire / lease renew / release.
  task_claim: taskSchemas.claim,
  task_renew: taskSchemas.renew,
  task_release: taskSchemas.release,

  // Smart Search & AI Recommendations
  smart_search: smartSearchSchemas.search,
  get_recommendations: smartSearchSchemas.recommendations,

  // Typed-edge graph (Mandrel Core Redesign T2a)
  link: linkSchemas.link,
  unlink: linkSchemas.unlink,
  get_links: linkSchemas.get_links,

  // recall_thread (Mandrel Core Redesign T3) — the traversal-narrative headline tool
  recall_thread: recallThreadSchemas.recall_thread,

  // Branch position (PHASE 1 positional membership).
  branch_open: branchSchemas.branch_open,
  branch_current: branchSchemas.branch_current,
  branch_close: branchSchemas.branch_close,
  branch_history: branchSchemas.branch_history,

  // Mutable branch membership (P3) — declare / remove a record's branch.
  branch_assign: branchSchemas.branch_assign,
  branch_unassign: branchSchemas.branch_unassign,

  // DEPRECATED anchor aliases (retired by PHASE 1 — WARN and delegate to branch_*).
  thread_set: threadSchemas.thread_set,
  thread_current: threadSchemas.thread_current,
  thread_clear: threadSchemas.thread_clear
  // Git Integration Tools - DELETED (C4, 2026-06-09)
  // 3 dormant git MCP tools (git_session_commits, git_commit_sessions,
  // git_correlate_session) removed; live gitTracker service retained.

  // Session Management - DELETED (2025-10-24)
  // 5 session tools removed - sessions auto-manage via SessionTracker service
};
