/**
 * Task: the `tasks` read model. A leaf types module so services/ can name the shape without
 * importing handlers/tasks.ts (layering: services never import handlers). handlers/tasks.ts
 * re-exports it, so every existing importer is unchanged.
 */
import type { EntryRuleReport } from '../config/taskStageConfig.js';

export interface Task {
    id: string;
    projectId: string;
    sessionId?: string;  // TS005-1: Link to session where task was created
    title: string;
    description?: string;
    type: string;
    status: 'todo' | 'in_progress' | 'blocked' | 'completed' | 'cancelled';
    /**
     * The Punch List lane (migration 101) — SOURCE OF TRUTH over
     * `status`, kept in sync by DB trigger tasks_stage_status_sync. Null when the task is
     * cancelled or predates this migration.
     */
    stage: string | null;
    priority: 'low' | 'medium' | 'high' | 'urgent';
    dependencies: string[];
    tags: string[];
    metadata: Record<string, any>;
    assignedTo?: string;  // Simple string, no FK
    createdBy?: string;   // Simple string, no FK
    progress: number;
    startedAt?: Date;
    completedAt?: Date;
    /**
     * WHEN THIS TASK LEFT THE BOARD, by either terminal door — completed OR cancelled
     * (migration 098). Distinct from `completedAt`, which means "reached
     * completed" and keeps its exact prior meaning. Absent-when-absent, like `blockedOn`.
     */
    closedAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
    // ── P5.5 / migration 093 ───────────────────────────────────────────────────────
    /**
     * WHO must act next: 'human' | 'agent' | 'external'; null = nobody in particular.
     * OPTIONAL AND ABSENT-WHEN-ABSENT: on a database that has not had migration 093
     * applied, mapTask omits this key entirely rather than reporting `null`. Those are two
     * different claims — "nobody is blocking this" and "this deployment cannot answer" —
     * and a read model that collapses them lies to every consumer downstream.
     */
    blockedOn?: string | null;
    /** The structured DEADLINE. Same absent-when-absent rule as `blockedOn`. */
    dueAt?: Date | null;
    /**
     * SOFT-DELETE stamp . Same absent-when-
     * absent rule: only a projection that selected `archived_at` carries the key, and an
     * `includeArchived:true` list is the read that needs it — without it a caller cannot tell
     * which of the returned rows are the archived ones.
     */
    archivedAt?: Date | null;
    /**
     * THE OTHER CARRIER OF "WHICH BRANCH IS THIS ON"  — the declared
     * `branch_memberships` row, as opposed to the `branch:<slug>` TAG in `tags`. Populated
     * by listTasks(), which joins it; see mapTask for why the three states are distinct.
     *
     * ⚠️ A TASK IS BRANCHLESS ONLY WHEN **BOTH** CARRIERS ARE EMPTY. They are different
     * facts and they disagree in BOTH directions on live data: tasks with a declared
     * membership and no tag (invisible to a tag-keyed count), and tasks with a tag and no
     * membership (invisible to graph traversal). A consumer that counts on one of them
     * alone is not measuring "branchless" — it is measuring "missing the carrier I happened
     * to read", which is the miscount this field exists to make fixable.
     */
    branchMembership?: { spineId: string; spineType: string; source: string } | null;
    /**
     * Tag-grammar warnings from THIS write (SCOPE §3.3). Present only when the write
     * produced one. NOTHING WAS REJECTED AND NOTHING WAS DROPPED — the tag is stored; this
     * says it probably will not thread the way its prefix implies.
     */
    tagWarnings?: string[];
    /** : observe-mode report of a punch created at a non-entry stage (applied, not refused). */
    entryRule?: EntryRuleReport;
    // ── ATOMIC TASK CLAIM ────────────────────────────
    /** Optimistic-lock counter, bumped by a DB trigger on EVERY update (surface-independent). */
    version?: number;
    // NO `claimId` FIELD HERE, DELIBERATELY. A read model is what every reader gets, and a
    // fencing token published to every reader is not a fence — it is a BEARER CAPABILITY:
    // worker B reads A's token off a task read, presents it, and both are live owners. That
    // is the exact bug this feature exists to kill, so the token never leaves the DB on a
    // READ path. It is returned ONLY to the caller that just won or re-affirmed the claim
    // (task_claim / task_renew build their result from CLAIM_SQL's RETURNING, not from here).
    // A reader still gets everything needed to reason about a claim WITHOUT holding it:
    /** Who holds the claim — ATTRIBUTION ONLY, never the lock key. */
    claimActor?: string | null;
    /** Lease deadline; a claim at/after this instant is expired and re-claimable. */
    claimExpiresAt?: Date | null;
    /** True when a claim is present AND its lease has not elapsed. */
    claimLive?: boolean;
    /**
     * Vector-similarity score (0–100) to the search query, populated ONLY by searchTasks()
     * when a semantic `query` was supplied. Mirrors the identically-named
     * field on TechnicalDecision and the `similarity` context_search surfaces, so all three
     * sources hand smart_search the same shape and the merge adapter reads one field name.
     * Undefined for list/details/create/update results and for filter-only searches.
     *
     * IT IS THE COSINE ALONE, clamped to [0,100]. The exact-id / partial-tag BOOST is NOT
     * added into it — it rides `idTagHit` below. See the note in searchTasks() for why this
     * source reports the two facts separately instead of summing them like decisions do.
     *
     * ⚠️ DISPLAY ONLY — IT IS ROUNDED. Do not rank on it; rank on `cosineScore`.
     */
    similarity?: number;
    /**
     * The RAW, UNROUNDED cosine in [0,1] this row ranked on. Populated only
     * by searchTasks().
     *
     * WHY IT IS SEPARATE FROM `similarity`. `similarity` is quantised to one decimal of a
     * PERCENTAGE — i.e. to 0.001 of a cosine — because it is a number rendered to a human.
     * smart_search's merge sorts every source into ONE list, so a source that hands the merge
     * its display number is asking the global sort to rank on a rounded quantity: two rows
     * 0.0004 apart become an exact tie and are then separated by the date/id tiebreakers
     * instead of by relevance. handlers/smartSearch.ts's CONTEXT adapter already states this
     * rule ("RANK ON THE SORT KEY … not the display number"); this field is what lets the task
     * source obey it. MEASURED: with the adapter reading the rounded field, the merged score
     * differed from an independent recomputation by 2.0e-4 — small, but it is drift with no
     * upside, and it is drift in the one number the whole merge is sorted by.
     */
    cosineScore?: number;
    /**
     * TRUE when this row matched the query as an exact-id prefix or a partial tag.
     * Populated ONLY by searchTasks(); undefined everywhere else.
     *
     * It is a BOOLEAN, not a number, on purpose: the magnitude of the boost is a ranking
     * policy owned by ONE constant (SEARCH_ID_MATCH_SCORE_BOOST), and a source that reported
     * its own already-multiplied number would be a second place that policy lives. The row
     * reports the FACT; the merge adapter applies the policy.
     */
    idTagHit?: boolean;
}
