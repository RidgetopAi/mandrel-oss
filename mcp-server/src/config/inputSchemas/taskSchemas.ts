import { z } from 'zod';
import { TASK_BULK_MAX_IDS, TASK_MAX_DEPENDENCIES } from '../taskConfig.js';
import { cap, transientCap } from '../fieldLimits.js';
import { TASK_LIST_SORTS, type TaskListSort } from '../blockedOnConfig.js';
import { taskTypeEnum } from '../taskPriorityConfig.js';
import { artifactFreeText, baseLimit, baseMetadata, baseTagsFilter, baseTagsWrite, claimToken, coercedBoolean, coercedInt, identityString, linksParam, uuidOrShortId } from './primitives.js';
import { punchParam, taskBlockedOnEnum, taskPriorityEnum, taskStageEnum, taskStatusEnum } from './taskParams.js';

// Task Management Schemas
export const taskSchemas = {
  create: z.object({
    // BOUNDARY HYGIENE: artifactFreeText rejects a title carrying raw
    // leaked tool-call XML (a degraded client's serialized call bleeding into the value).
    title: artifactFreeText(z.string().min(1).max(cap('tasks.title'))),
    // THE HEADLINE FIX: was .max(2000) against a TEXT column. That cap
    // rejected a live incident record three times in two minutes and forced a spec out of
    // a task and into a context — breaking the "task is the spine of a thread" doctrine.
    // A task description now carries whatever the writer needs, guarded only by the shared
    // anti-abuse ceiling. BOUNDARY HYGIENE: + artifactFreeText — the 12
    // corrupted records leaked raw `</description>`/`<parameter name=` XML here; reject it
    // at the edge (code-span-quoted docs still pass).
    description: artifactFreeText(z.string().max(cap('tasks.description'))).optional(),
    type: taskTypeEnum.optional().default('general'),
    priority: taskPriorityEnum.optional().default('medium'),
    status: taskStatusEnum.optional(),
    // DRIFT-FIX (the (b) direction): was an UNBOUNDED z.string() over a
    // varchar(200) column with nothing truncating in between — a 201-char assignee passed
    // validation and detonated in Postgres as a raw 22001 surfaced as a 500. Bounded to the
    // column so it fails with an actionable zod message at the edge instead. BOUNDARY
    // HYGIENE: + identityString — reject the literal "null"/"undefined" a
    // degraded client stringifies in (the incident stored assignedTo = the string "null").
    assignedTo: identityString(z.string().max(cap('tasks.assigned_to'))).optional(),
    // DRIFT-FIX (nit 4): createdBy is a REAL column (tasks.created_by, a
    // free-form string — who/what created the task) and handleCreate already forwards
    // args.createdBy into tasksHandler.createTask, but it was NEVER declared here. Under
    // strict mode an undeclared key is REJECTED, so the genuine capability
    // was unreachable through MCP. Declare it (string, like assignedTo) so it's reachable.
    // Bounded to its varchar(200) column — same (b)-direction fix as assignedTo.
    // BOUNDARY HYGIENE: + identityString — createdBy was stored NULL/"null"
    // by the degraded session; reject the literal-string form at the edge.
    createdBy: identityString(z.string().max(cap('tasks.created_by'))).optional(),
    // SHORT-ID CONTRACT FIX: each dependency now accepts a full UUID OR an
    // 8+-hex short id (uuidOrShortId) — the SAME id shape every other id-taking tool
    // accepts — instead of a bare z.string() that passed a short id straight to the
    // `dependencies uuid[]` column and let Postgres blow up with a raw "invalid input
    // syntax for type uuid" cast error. handleCreate then resolves each id → full UUID via
    // the ONE shared resolver (idResolver) before the INSERT. Cap is config-driven
    // (TASK_MAX_DEPENDENCIES) — no hardcoded literal.
    dependencies: z.array(uuidOrShortId()).max(TASK_MAX_DEPENDENCIES).optional(),
    // DECLARED STRUCTURAL PARENT: the ONLY source of a `subtask_of` edge.
    // Position ("standing on" a task branch) never mints it — a structural containment
    // claim needs explicit intent (precedence ladder). Same id shape +
    // resolver as `dependencies` (full UUID or 8+-hex short id, project-scoped).
    parentTaskId: uuidOrShortId().optional(),
    // FIRST-CLASS `links` WRITE PARAM — T5a PARITY for tasks. context_store
    // and decision_record have had this since T5a; task_create was the gap, which is part of
    // why tasks were born graph leaves. mintExplicitLinks is source-agnostic, so this is
    // nearly free. SAME schema object the other two use — one definition, no drift.
    links: linksParam,
    tags: baseTagsWrite,
    // ── P5.5 / migration 093 ─────────────────────────────────────────────────────
    // "Waiting on a human" becomes a FIELD instead of a tag convention. These two params
    // are what make the column reachable through the public tool surface at all — a column
    // no tool can write is not a feature. On a deployment that has not run migration 093,
    // supplying either is a TYPED ERROR naming the migration (nothing is written), never a
    // silent drop; see services/taskBlockedOnCapability.assertBlockedOnWritable.
    blockedOn: taskBlockedOnEnum.nullable().optional(),
    // A DEADLINE, and the only deadline this product treats as authoritative. Accepted as an
    // ISO-8601 datetime so a client never has to guess a format; a date found in a task's
    // PROSE is a different, weaker thing that the briefing labels `due?` and never sorts by.
    dueAt: z.string().datetime({ offset: true }).nullable().optional(),
    projectId: z.string().optional(),
    metadata: baseMetadata,
    // THE PUNCH LIST LANE (migration 101). Optional; task_list can
    // filter on it. Setting stage:'ready' REQUIRES title + metadata.punch.doneWhen +
    // metadata.punch.proofKind + a resolved project — see services/taskPunchCompleteness.ts.
    stage: taskStageEnum.optional(),
    punch: punchParam
  }),

  list: z.object({
    status: taskStatusEnum.optional(),
    // Same single-or-array shape `statuses` gives task_status, deliberately: task_list's
    // `stage` accepts either a single value or an array so a board asking "everything in
    // ready or claimed" is one call, not one per stage.
    stage: z.union([taskStageEnum, z.array(taskStageEnum).min(1).max(7)]).optional(),
    // DRIFT-FIX (nit 4): `statuses` is a REAL multi-status filter the
    // handler honors (listTasks builds `status IN (...)` from it) and takes PRECEDENCE
    // over the single `status` when present. It was read (args.statuses) but never
    // declared, so strict mode rejected it → a genuinely-useful filter was unreachable.
    // Declare it as an array of the same task-status enum so the values stay aligned.
    statuses: z.array(taskStatusEnum).min(1).max(5).optional(),
    priority: taskPriorityEnum.optional(),
    // DRIFT-FIX (nit 4): `phase` is a REAL filter the handler honors
    // (listTasks matches it against the tags array). Read (args.phase) but never
    // declared → rejected under strict mode. Declare it (a short string) so it's
    // reachable. The handler expands it to every separator/case spelling of the phase
    // tag before matching (config/phaseTagConfig.ts) — it is NOT a bare
    // `phase-` prefix any more, and that mattered: 82 tasks on prod carry a phase tag
    // with no `phase-` spelling among their tags at all, so the dash-only lookup could not
    // return them for any value.
    phase: z.string().min(1).max(transientCap('phaseFilter')).optional(),
    // assignedTo (NOT assignedAgent): the handler reads args.assignedTo and the
    // column is `assigned_to` (a simple string, not an FK/uuid — same as
    // task_create/task_update/bulk_update). The prior `assignedAgent` name + .uuid()
    // both diverged from the handler read, so this filter was silently dropped
    // (zod .parse() strips the undeclared assignedTo → undefined at the handler).
    // Bounded to the assigned_to column: a filter value longer than the
    // column can never match a stored row, so accepting it only defers a pointless query.
    assignedTo: z.string().max(cap('tasks.assigned_to')).optional(),
    type: taskTypeEnum.optional(),
    tags: baseTagsFilter,
    limit: baseLimit,
    // A7: pagination. Previously task_list had no offset, so with default limit 10
    // (max 100) any row beyond the first 100 was unreachable through the tool. Mirrors
    // context_search's offset so callers can page. THE STANDING RULE:
    // every numeric param is declared through coercedInt()/coercedFloat(). This comment
    // used to point at context_search's BARE z.number() as the thing to copy, and that is
    // exactly how the defect spread — copy the HELPER, never a bare z.number().
    offset: coercedInt(z.number().int().min(0).optional()),
    // STRICT-MODE SAFETY: tasks.routes.handleList reads args.projectId
    // via resolveProjectId to scope the list — a REAL accepted-and-used param that was
    // missing from the schema. Under strict mode a legitimate project-scoped task_list
    // call (the retrievalErgonomics contract exercises exactly this) would be wrongly
    // rejected. Declare it (don't drop it) — declared == accepted == handler-reads.
    projectId: z.string().optional(),
    // SOFT-DELETE: exclude archived tasks by default; includeArchived
    // reveals them. coercedBoolean() for the string-from-bridge boolean.
    includeArchived: coercedBoolean().optional(),
    // ── THE DEADLINE IS READABLE ─────────────────────────────────
    // `due_at` (migration 093) could be WRITTEN by task_create/task_update and read by
    // NOTHING: the only surface that consulted it was project_briefing's "Waiting on a
    // human" section, which selects blocked_on='human' first — so a deadline on a task
    // blocked on anything else was unanswerable without raw SQL. These two params make
    // "what is due in the next N days" a tool call.
    // Same datetime shape task_create's `dueAt` accepts, deliberately: a caller should
    // never have to format the value differently to filter on it than to set it.
    dueBefore: z.string().datetime({ offset: true }).optional(),
    // ── THE FLOW FILTERS (gap 4) ──────────────────────────────────
    // A board that cannot report on itself. Answering "do we generate more tasks than we
    // close?" cost a full 1,212-row list sweep PLUS 1,212 `task_details` calls, because
    // `dueBefore` filters the DEADLINE only and there was no date filter on creation or on
    // closure at all. A report that expensive gets run once by hand and never again.
    //
    // Same datetime shape as `dueBefore`, deliberately: a caller should never have to format
    // an instant differently depending on which column it is compared against.
    createdAfter: z.string().datetime({ offset: true }).optional(),
    createdBefore: z.string().datetime({ offset: true }).optional(),
    // `closedAfter` and NOT `completedAfter`: a flow question that counts only COMPLETIONS is
    // the wrong question, and it is the one that hid the 2026-08-19 cull of 107 tasks — the
    // largest outflow event in our history — because those tasks were CANCELLED. `closed_at`
    // (migration 098) covers both terminal doors. REFUSED, never silently dropped, on a
    // database that has no such column — see services/taskClosedAtCapability.ts.
    closedAfter: z.string().datetime({ offset: true }).optional(),
    // DERIVED from config/blockedOnConfig.TASK_LIST_SORTS — not a hand-written enum, so
    // the advertised values, the accepted values and the orderings listTasks implements
    // are one declaration (CLASSES.md C5: two copies of one list drift).
    sort: z.enum(TASK_LIST_SORTS as unknown as [TaskListSort, ...TaskListSort[]]).optional()
  }),

  update: z.object({
    // Accepts a full UUID OR an 8+-hex short id; resolved (project-scoped)
    // in the handler.
    taskId: uuidOrShortId(),
    status: taskStatusEnum.optional(),
    priority: taskPriorityEnum.optional(),
    // THE TYPE OF THE WORK, EDITABLE (batch-5 lane K). `type` is a REAL column that
    // task_create writes and task_list FILTERS ON, and until now NOTHING could change it
    // after the fact: it was absent from this schema (so strict mode REJECTED it) and
    // absent from the handler's SET-clause builder (so there was no write path to reach
    // even if it had been declared). A task filed as `general` in a hurry was `general`
    // forever. That was survivable only while the Command backend wrote the column with
    // its own raw SQL; the moment that backend delegates its update to THIS tool, the
    // TaskDrawer's type control breaks — a capability lost to a correct refactor.
    // SAME `taskTypeEnum` as create, deliberately: create and update cannot disagree
    // about what a valid type is, and the DB CHECK constraint has exactly one mirror in
    // this file (a past incident — one centralized definition, not N copies).
    // No `.default()` here, unlike create: on an UPDATE, omitted must mean "do not touch
    // this column", and a default would silently rewrite every un-named task to
    // `general` on any other edit.
    type: taskTypeEnum.optional(),
    // A5: assignees are free-form strings everywhere else (task_create / bulk_update)
    // and the `assigned_to` column is varchar(200), NOT a uuid FK. The prior
    // .uuid() here rejected every real (non-UUID) assignee. Align to a plain string,
    // bounded to the column. BOUNDARY HYGIENE: +
    // identityString — the update path is the sibling of create, so guard it too (the
    // whole class, not just the reported create surface).
    assignedTo: identityString(z.string().max(cap('tasks.assigned_to'))).optional(),
    // A4: priority + progress are REAL columns on `tasks` and are now wired through
    // route→handler (they were previously accepted by zod but silently dropped — the
    // route forwarded only status/assignedTo/metadata).
    progress: coercedInt(z.number().int().min(0).max(100).optional()),
    // ── THE APPEND AFFORDANCE ────────────────────────────────────
    // `notes` was previously REMOVED from this schema, reasoning "there is no `notes`
    // column on `tasks`, so advertising it would be a promise the handler cannot keep".
    // The promise IS keepable — `task_bulk_update` has kept it since an earlier change by writing
    // to the `metadata` jsonb column — and removing it here is what left "record where
    // this task now stands" with no home at all. MEASURED 2026-08-21: two independent
    // actors in one session reached for `notes`, were correctly rejected by strict mode,
    // read the schema, found `description`, and used it. `description` is a SILENT FULL
    // REPLACE, so one of them destroyed a build spec. The absent affordance was the trap.
    //
    // It APPENDS a timestamped, actor-attributed entry to `metadata.noteLog` and does not
    // touch `description`. Not a text column (jsonb has no length), so the cap is a
    // judgement bound stated in config, matching bulk_update's.
    // BOUNDARY HYGIENE: `notes` is METADATA BY ANOTHER DOOR — the handler
    // APPENDS it into `metadata.noteLog`, so a leak here lands in the exact bag the
    // baseMetadata scan above now guards. Scanning it at the param keeps the two doors to one
    // destination under one rule instead of leaving the back one open.
    notes: artifactFreeText(z.string().max(transientCap('bulkUpdateNotes'))).optional(),
    // DRIFT-FIX (nit 4): metadata is a REAL column (tasks.metadata jsonb)
    // and handleUpdate already forwards args.metadata into updateTaskStatus (which writes
    // it), but it was NEVER declared here → rejected under strict mode, so updating a
    // task's metadata through MCP was impossible. Declare it (baseMetadata, like
    // task_create / task_bulk_update) so the existing persist path is reachable.
    // metadata is now MERGED shallow over existing (T1 item 6) — explicit null deletes a key.
    metadata: baseMetadata,
    // CURATE (T1 item 5): edit title / description / tags after the fact (previously
    // task_update could touch only status/priority/assignee/progress/metadata).
    // DRIFT-FIX: title was .max(255) with a comment noting it sat "well
    // under the column's varchar(500)" — an invented limit the schema never asked for, and
    // an EDIT path that could not express a title task_create could. description was
    // .max(2000) against TEXT — the same cap that forced specs out of tasks. Both now
    // derive from the column, so create and update agree by construction.
    // BOUNDARY HYGIENE: + artifactFreeText on the edit path too, so a
    // curate/edit can't smuggle in the leaked-XML the create path now rejects.
    title: artifactFreeText(z.string().min(1).max(cap('tasks.title'))).optional(),
    description: artifactFreeText(z.string().max(cap('tasks.description'))).optional(),
    tags: baseTagsWrite,
    // ── P5.5 / migration 093 ─────────────────────────────────────────────────────
    // "Waiting on a human" becomes a FIELD instead of a tag convention. These two params
    // are what make the column reachable through the public tool surface at all — a column
    // no tool can write is not a feature. On a deployment that has not run migration 093,
    // supplying either is a TYPED ERROR naming the migration (nothing is written), never a
    // silent drop; see services/taskBlockedOnCapability.assertBlockedOnWritable.
    // DEPENDENCIES BECOME EDITABLE (gap 2 — the round-2 correction).
    //
    // This column was WRITE-ONCE AT CREATE: declared on task_create, absent from this schema
    // AND from the handler's SET-clause builder, so no task could acquire a dependency after
    // the moment it was filed. That is why `dependencies` is non-empty on ZERO rows
    // fleet-wide — it is emptied by its own unreachability, not by disuse. A task becomes
    // blocked LATER, by definition, so the honest channel for "task X must land first" was
    // missing at exactly the moment anyone needed it. Same declared-but-unreachable defect
    // this surface has now hit five times (see the DRIFT-FIX notes on task_update above).
    //
    // Making it writable is what makes the blocked-needs-a-named-blocker rule SATISFIABLE
    // rather than merely strict — without it the rule would force authors onto `blockedOn`,
    // whose enum has no value meaning "another task", and a forced wrong value poisons
    // project_briefing's "Waiting on a human". Same cap and item shape as task_create.
    dependencies: z.array(uuidOrShortId()).max(TASK_MAX_DEPENDENCIES).optional(),
    blockedOn: taskBlockedOnEnum.nullable().optional(),
    // A DEADLINE, and the only deadline this product treats as authoritative. Accepted as an
    // ISO-8601 datetime so a client never has to guess a format; a date found in a task's
    // PROSE is a different, weaker thing that the briefing labels `due?` and never sorts by.
    dueAt: z.string().datetime({ offset: true }).nullable().optional(),
    // projectId scopes the SHORT-ID resolution of taskId to one project.
    // Optional + not an updatable field, so it's excluded from the .refine "at least one
    // field to update" check below. Declared so strict mode accepts it.
    projectId: z.string().optional(),
    // ATOMIC TASK CLAIM (an earlier task SPEC §6.5; fence widened by an earlier task): the
    // FENCING token. While a claim is LIVE, EVERY task_update mutation requires it (or the
    // audited force) — the old "content fields never need it" carve-out was the field-shaped
    // hole a forged progress/metadata write walked through. A supplied token is VALIDATED on
    // every update regardless of fields; an invalid one is a typed rejection, never ignored.
    // Also implicitly renews the lease, and clears the claim on a terminal status. Neither
    // claimId nor force is an "updatable field", so both are excluded from the .refine below.
    claimId: claimToken().optional(),
    // The audited human escape hatch: deliberately override a LIVE claim held by someone
    // else. Exists for humans on the dashboard, not for agents racing each other.
    force: coercedBoolean().optional(),
    // THE PUNCH LIST LANE (migration 101). Setting stage:'ready'
    // REQUIRES title + metadata.punch.doneWhen + metadata.punch.proofKind + a resolved
    // project, evaluated against the MERGED (existing + this call's) state — see
    // services/taskPunchCompleteness.ts.
    stage: taskStageEnum.optional(),
    punch: punchParam
  }).refine(
    // P5.5: blockedOn/dueAt are REAL updatable fields, so an update that sets ONLY one of
    // them must be accepted. Leaving them out of this predicate would advertise a param and
    // then reject every call that used it alone — the exact "declared but unreachable"
    // defect an earlier task nit 4 catalogued four times in this same file.
    data => data.status !== undefined || data.priority !== undefined ||
            data.assignedTo !== undefined || data.progress !== undefined ||
            data.metadata !== undefined || data.title !== undefined ||
            data.description !== undefined || data.tags !== undefined ||
            data.blockedOn !== undefined || data.dueAt !== undefined ||
            // an earlier change: a DEPENDENCIES-ONLY update is the whole point of making the column
            // writable — "this task now waits on that one" must be a legal call on its own,
            // or the channel is advertised and then rejected. Omitting it here would have
            // reproduced the declared-but-unreachable defect one layer up from the one this
            // change exists to fix, which is precisely how this file's catalogue got long.
            data.dependencies !== undefined ||
            // an earlier change: a note ALONE is the whole point — "just record a status note" must
            // be a legal call, or the affordance is advertised and then rejected, which is
            // the "declared but unreachable" defect this file has catalogued repeatedly.
            data.notes !== undefined ||
            // Lane K: re-typing a task ALONE is the whole edit — "this is a bug, not a
            // feature" names no other field. Omitting it here would advertise the param
            // and then reject every call that used it by itself, which is the same
            // declared-but-unreachable defect one line up.
            data.type !== undefined ||
            // migration 101: a stage-only or punch-only update is the whole point of the
            // progressive-fill workflow (see punchParam) — must be legal alone.
            data.stage !== undefined ||
            data.punch !== undefined,
    { message: 'At least one field to update must be provided (status, priority, type, assignedTo, progress, metadata, title, description, tags, dependencies, blockedOn, dueAt, notes, stage, punch)' }
  ),

  bulk_update: z.object({
    // Each id accepts a full UUID OR an 8+-hex short id; resolved
    // (project-scoped) in the handler before the atomic bulk update.
    // MAX is CONFIG-DRIVEN (an earlier task — TASK_BULK_MAX_IDS, default 500): the old
    // hardcoded 50 rejected real bulk sweeps, and the bridge surfaced that rejection as a
    // bare `null` to the caller. The bulk UPDATE is one atomic `id = ANY($n)` statement, so
    // a large list is safe; exceeding the cap still fails with a CLEAR zod error, never null.
    task_ids: z.array(uuidOrShortId()).min(1).max(TASK_BULK_MAX_IDS),
    status: taskStatusEnum.optional(),
    // Bounded to the assigned_to column — the third sibling of the same
    // unbounded-over-varchar(200) bug (create / update / bulk_update). Guard the whole
    // class, not the instance. BOUNDARY HYGIENE: + identityString
    // — same reserved-string reject as create/update, the third sibling of that class.
    assignedTo: identityString(z.string().max(cap('tasks.assigned_to'))).optional(),
    priority: taskPriorityEnum.optional(),
    // the SAME taskTypeEnum task_create/task_update declare, so a value
    // legal in single cannot be illegal in bulk. It was undeclared here AND had no SET
    // clause in bulkUpdateTasks, which made a task's KIND write-once in bulk.
    type: taskTypeEnum.optional(),
    metadata: baseMetadata,
    // bulk_update's `notes` IS supported — the handler merges it into the metadata
    // jsonb column (see tasks.ts bulkUpdateTasks). Real + honored. Not a text column
    // (jsonb has no length), so this is a transient/judgement cap, stated in config.
    // BOUNDARY HYGIENE: `notes` is METADATA BY ANOTHER DOOR — the handler
    // APPENDS it into `metadata.noteLog`, so a leak here lands in the exact bag the
    // baseMetadata scan above now guards. Scanning it at the param keeps the two doors to one
    // destination under one rule instead of leaving the back one open.
    notes: artifactFreeText(z.string().max(transientCap('bulkUpdateNotes'))).optional(),
    projectId: z.string().optional(),
    // ATOMIC TASK CLAIM (SPEC §6.8): a bulk write cannot hold N claims, so
    // there is no claimId here — live-claimed rows are SKIPPED and reported through the
    // existing failed/errors shape. force:true overrides (audited per row).
    force: coercedBoolean().optional(),
    // NAMING A BLOCKER, IN BULK (gap 2). The SAME `taskBlockedOnEnum` that
    // task_create and task_update declare, so a value legal in single cannot be illegal in
    // bulk — the third sibling of the class an earlier task fixed for `type`.
    //
    // WHY IT HAD TO BE ADDED HERE AND NOT JUST DOCUMENTED: gap 2 makes a move to `blocked`
    // REFUSE unless a blocker is named, and a board sweep blocking ten tasks behind one
    // freeze is a real, common use of this tool. Without this param the fail-closed rule
    // would be unsatisfiable on this path — a rule that closes the product rather than a
    // hole. Nullable so an explicit clear stays expressible and distinct from "said nothing".
    blockedOn: taskBlockedOnEnum.nullable().optional(),
    // THE PUNCH LIST LANE (migration 101) — same completeness gate as
    // task_update, applied per row. A bulk sweep into stage='ready' that would leave ANY
    // targeted row incomplete refuses the WHOLE call rather than partially applying, matching
    // this tool's existing atomic-bulk contract.
    stage: taskStageEnum.optional(),
    punch: punchParam
  }),

  details: z.object({
    // Accepts a full UUID OR an 8+-hex short id; resolved (project-scoped)
    // in the handler.
    taskId: uuidOrShortId(),
    projectId: z.string().optional()
  }),

  progress_summary: z.object({
    groupBy: z.enum(['phase', 'status', 'priority', 'type', 'assignedTo']).optional().default('phase'),
    projectId: z.string().optional(),
    // RECONCILE WITH task_list: exclude archived by default so summary
    // counts match a status-filtered task_list; includeArchived:true counts them too.
    includeArchived: coercedBoolean().optional()
  }),

  // SOFT-DELETE / ARCHIVE: reversible cleanup. delete → archived_at=now();
  // restore → archived_at=NULL. Distinct from the `cancelled` STATUS (a lifecycle state):
  // archive removes a task from default listings entirely, reversibly. Accepts full UUID
  // or 8+-hex short id (resolved project-scoped in the handler).
  delete: z.object({
    taskId: uuidOrShortId(),
    projectId: z.string().optional(),
    // ATOMIC TASK CLAIM (SPEC §6.8): archiving a live-claimed task yanks it
    // off the board under its holder — refused by default, force:true overrides (audited).
    force: coercedBoolean().optional()
  }),
  restore: z.object({
    taskId: uuidOrShortId(),
    projectId: z.string().optional()
  }),

  // CANCEL: a dedicated convenience tool that sets status='cancelled' —
  // a first-class lifecycle state (the tasks.status column accepts it; taskStatusEnum
  // includes it; task_list/details already render it). `cancelled` was already reachable
  // via task_update/task_bulk_update; this is the explicit, self-documenting verb. Accepts
  // a full UUID or 8+-hex short id, resolved project-scoped in the handler. Idempotent.
  cancel: z.object({
    taskId: uuidOrShortId(),
    projectId: z.string().optional(),
    // cancel_task IS task_update(status='cancelled'), so it is an OWNERSHIP write and is
    // fenced identically — it therefore takes the same claimId/force (guard the
    // whole class, not just the surface the bug was reported on).
    claimId: claimToken().optional(),
    force: coercedBoolean().optional()
  }),

  // ── ATOMIC TASK CLAIM (SPEC v1 §6.1) ────────────────
  // A first-class claim lifecycle, DELIBERATELY separate from ordinary editing: task_update
  // must never auto-acquire ownership.
  claim: z.object({
    taskId: uuidOrShortId(),
    // ATTRIBUTION ONLY — never the lock key (SPEC D2). NOT a "default": the actor derived at
    // the edge (OAuth sub / X-Actor-ID) takes PRECEDENCE over this argument — declared data may
    // REFINE, never REPLACE, a verified identity (an earlier task / an earlier decision, closing
    // an earlier context). With composites off (the shipped default) a caller that HAS a derived
    // actor has this argument ignored; with them on it replaces only the handle segment under
    // that caller's own principal; it is used verbatim only when no actor is derivable.
    // Resolution lives in tasks.routes.ts#claimActor via refineActor() — one choke point.
    // Bounded to the claim_actor column, and guarded by identityString like every other
    // actor-ish field on this table.
    actor: identityString(z.string().max(cap('tasks.assigned_to'))).optional(),
    // The D1 status guard, caller-widenable but NEVER absent. Default lives in config
    // (TASK_CLAIM_CONFIG.defaultAllowedStatuses) so the claimable set is a named tunable.
    allowedStatuses: z.array(taskStatusEnum).min(1).max(5).optional(),
    // Optimistic-lock CAS. The version is bumped by a DB TRIGGER on every write path, so it
    // is honest regardless of which surface changed the row (SPEC D4).
    expectedVersion: coercedInt(z.number().int().min(0).optional()),
    // SHAPE only (a positive integer). The configured floor/ceiling is enforced by ONE
    // runtime check in TaskClaimService (typed `lease-out-of-bounds`), deliberately NOT
    // mirrored here: a zod bound would freeze TASK_CLAIM_CONFIG's value at MODULE LOAD, so
    // an operator retuning the lease via env would face a schema that disagrees with the
    // service — two sources for one rule, drifting. A 0-second lease (instantly
    // stealable) is still rejected, just by the source that owns the rule.
    leaseSeconds: coercedInt(z.number().int().positive().optional()),
    // ONLY for an idempotent retry: the token you already hold. Never a way to CHOOSE your
    // token on a fresh claim — a client-chosen fencing token is a forgeable lock. ENFORCED IN
    // SQL, not here: CLAIM_SQL only ever WRITES a freshly minted server-side uuid, and keeps
    // the presented one solely when it MATCHES the row's live claim (taskClaim.ts CLAIM_SQL).
    claimId: claimToken().optional(),
    projectId: z.string().optional()
  }),
  renew: z.object({
    taskId: uuidOrShortId(),
    claimId: claimToken(),
    // Shape only — bounds enforced by the service (see claim.leaseSeconds above).
    leaseSeconds: coercedInt(z.number().int().positive().optional()),
    projectId: z.string().optional()
  }),
  release: z.object({
    taskId: uuidOrShortId(),
    claimId: claimToken(),
    projectId: z.string().optional()
  })
};
