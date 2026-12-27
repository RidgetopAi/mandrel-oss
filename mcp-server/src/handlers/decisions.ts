/**
 * AIDIS Technical Decisions Handler
 * 
 * This is the INSTITUTIONAL MEMORY KEEPER - preventing teams from repeating mistakes!
 * 
 * Functions:
 * - Record architectural decisions with full context and rationale
 * - Track alternatives considered and why they were rejected
 * - Monitor decision outcomes and lessons learned
 * - Search decisions by impact, component, or topic
 * - Manage decision lifecycle (active -> deprecated -> superseded)
 * - Generate decision reports and summaries
 * 
 * This solves critical problems:
 * - "Why did we choose this library/framework/pattern?"
 * - "What were the trade-offs when we made this choice?"
 * - "Have we tried this approach before? What happened?"
 * - "What decisions are affecting this component?"
 * - Knowledge loss when team members leave
 */

import { db } from '../config/database.js';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { embeddingService } from '../services/embedding.js';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';
import type { TechnicalDecision, DecisionOption, DecisionType, ImpactLevel, Alternative } from '../types/decision.js';
import { buildDecisionEmbeddingText } from '../services/embedding/decisionEmbeddingText.js';
import { projectHandler } from './project.js';
import { noCurrentProjectMessage } from '../services/callerOpCall.js';
import { logDecisionEvent, logEvent } from '../middleware/eventLogger.js'; import { logger } from '../utils/logger.js';
import {
  readDecisionOpenShape, setDecisionEmbedding, readDecisionForAnswer,
  answerDecisionRow, readDecisionForDiscuss, discussDecisionRow, getDecisionRowById,
  updateDecisionReturning, countDecisionsInProject, countDecisionsByType, countDecisionsByStatus,
  countDecisionsByImpact, countDecisionsByImplementationStatus, countDecisionOutcomes,
  countRecentDecisions, countDecisionsByProject, countProjectsWithDecisions, findSimilarDecision,
} from '../repos/decisionsRepo.js';
// SCOPE §3.3, folded into P5.5. `decision_record` / `decision_update` stored tags COMPLETELY
// RAW — the ONLY callers of validateAndNormalizeTags were handlers/context.ts:302 and :1414.
// ⚠️ IT WARNS AND STORES. The function's contract is "NEVER throws, NEVER rejects, NEVER
// drops a tag" (utils/threadingTags.ts:137-138) and that is load-bearing: this change rides
// inside a schema migration, and a validator that began REJECTING would be a breaking change
// for every customer in the worst possible packaging (SCOPE §8.6).
import { validateAndNormalizeTags } from '../utils/threadingTags.js';
// 98662108 — see services/tagSpellingWriteCheck.ts. Decisions are the other write path
// that stored tags unvalidated, so they get the same warning as tasks.
import { tagSpellingWriteWarnings } from '../services/tagSpellingWriteCheck.js';
import { recordWriteWithoutSession } from '../utils/sessionObservability.js';
import { metadataMergeSql } from '../utils/metadataMerge.js';
import { capSearchLimit } from '../utils/idResolver.js';
import { searchDecisionRows, countDecisionRows } from '../repos/decisionSearchRepo.js';
import type { SearchDecisionsRequest } from '../repos/decisionSearchRepo.js';

export type { SearchDecisionsRequest } from '../repos/decisionSearchRepo.js';
import { triggerBeliefAdjudication } from '../services/belief/beliefHook.js';
import { onEmbedFailure } from '../services/embedResilience.js';
import { IMPLEMENTATION_STATUSES } from '../config/decisionVocab.js';
import type { DecisionStatus, OutcomeStatus, ImplementationStatus, AnswerStatus } from '../config/decisionVocab.js';
import { SupersessionRefusedError, refuseSupersededWithoutReplacement } from '../services/decisionSupersession.js';
import { writeDecisionUpdate } from '../services/decisionUpdateUow.js';
import { archiveCallOf, type ArchiveRouteContext } from '../services/archiveUow.js';
import { archiveDecisionOp, restoreDecisionOp, type DecisionArchiveResult } from '../services/decisionArchive.js';
import { persistDeclaredLimbsForRow } from '../services/declaredLimbsStore.js';
import { insertDecisionRow } from '../services/decisionRecordUow.js';
import type { CallContext } from '../identity/callContext.js';
import { runDecisionInboxWrite } from '../services/decisionAnswerUow.js';

export { buildDecisionEmbeddingText };

/** Format a JS number[] as a pgvector literal: `[a,b,c]`. */
function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`;
}

/**
 * Typed refusal for a malformed OPEN decision: "an OPEN
 * decision carries a question + options with pros/cons, or is refused." Thrown BEFORE any
 * INSERT/UPDATE runs (see validateOpenDecisionShape's call sites in recordDecision /
 * updateDecision) — NOTHING IS WRITTEN. `field` names exactly which part of the shape
 * failed, so the caller can fix that one thing rather than re-guess the whole payload.
 */
export class DecisionOpenValidationError extends Error {
  readonly code = 'DECISION_OPEN_INVALID';

  constructor(public readonly field: string, message: string) {
    super(`${message} NOTHING WAS WRITTEN. [DECISION_OPEN_INVALID:${field}]`);
    this.name = 'DecisionOpenValidationError';
  }
}

/**
 * The invariant: an OPEN decision must carry a non-empty `question` AND >=2 `options`,
 * each with >=1 pro and >=1 con (and a non-empty, unique `key`+`label` — required for
 * `decision_answer` to be able to select one unambiguously). Checked in this ORDER
 * (question -> option count -> per-option shape) so the refusal names the FIRST thing
 * wrong, matching the acceptance order (an earlier decision item 1: "no question, or one
 * option, or an option with empty pros or empty cons").
 *
 * PURE — no DB, no throw-vs-return ambiguity (it only ever throws or returns void) — so
 * both recordDecision (the call's own fields) and updateDecision (the MERGED row: existing
 * question/options overridden by whichever this call supplied) share ONE definition of
 * "well-formed".
 */
export function validateOpenDecisionShape(
  question: string | null | undefined,
  options: DecisionOption[] | null | undefined,
): void {
  if (!question || !question.trim()) {
    throw new DecisionOpenValidationError(
      'question',
      "An OPEN decision requires a non-empty `question` — the one sentence being decided."
    );
  }

  const opts = options ?? [];
  if (opts.length < 2) {
    throw new DecisionOpenValidationError(
      'options',
      `An OPEN decision requires at least 2 options to choose between (got ${opts.length}).`
    );
  }

  const seenKeys = new Set<string>();
  opts.forEach((opt, i) => {
    const label = `options[${i}]`;
    if (!opt?.key || !opt.key.trim()) {
      throw new DecisionOpenValidationError('options', `${label} is missing a non-empty \`key\`.`);
    }
    if (seenKeys.has(opt.key)) {
      throw new DecisionOpenValidationError(
        'options',
        `${label} reuses key "${opt.key}" — option keys must be unique so decision_answer can select one unambiguously.`
      );
    }
    seenKeys.add(opt.key);
    if (!opt.label || !opt.label.trim()) {
      throw new DecisionOpenValidationError('options', `${label} ("${opt.key}") is missing a non-empty \`label\`.`);
    }
    if (!opt.pros || opt.pros.length === 0) {
      throw new DecisionOpenValidationError(
        'options[].pros',
        `${label} ("${opt.key}") has no pros — every option needs at least one pro.`
      );
    }
    if (!opt.cons || opt.cons.length === 0) {
      throw new DecisionOpenValidationError(
        'options[].cons',
        `${label} ("${opt.key}") has no cons — every option needs at least one con.`
      );
    }
  });
}

/**
 * Typed refusal for `decision_answer` / `decision_discuss`.
 * Distinct from DecisionOpenValidationError: this is not "malformed shape", it's "the
 * ACTION doesn't apply to this row's current state" — already decided, or an option key
 * that doesn't exist on this row's own `options`. Thrown before any UPDATE — the row is
 * unchanged.
 */
export class DecisionInboxActionError extends Error {
  constructor(
    public readonly code: 'DECISION_ALREADY_DECIDED' | 'DECISION_UNKNOWN_OPTION',
    message: string,
  ) {
    super(`${message} [${code}]`);
    this.name = 'DecisionInboxActionError';
  }
}

export type { DecisionStatus } from '../config/decisionVocab.js';
export type { TechnicalDecision, DecisionOption, DecisionType, ImpactLevel, Alternative };

// LEARNING-LOOP VOCABULARY — re-exported from the single-source domain
// (config/decisionVocab.ts) rather than re-declared here. These two unions
// used to be hand-written copies of the same lists the zod validator, the opRegistry help
// text, and the DB CHECK constraints each spell out independently; adding the read filter
// this task needed would have made a fifth and sixth copy.
export type { OutcomeStatus, ImplementationStatus } from '../config/decisionVocab.js';

/**
 * Normalize a caller-supplied pagination offset to a non-negative integer.
 *
 * ONE definition, exported, because TWO consumers need the SAME number and a disagreement
 * between them is a lying `hasMore`: the handler uses it to build `OFFSET $n`, and the route
 * uses it to compute `offset + returned < total`. If the route clamped differently from the
 * SQL, `hasMore` would describe a window the query never returned. Absent, null, negative,
 * NaN and non-integer all collapse to 0 — i.e. the first page, which is exactly the
 * pre-change behaviour.
 */
export function normalizeOffset(offset: unknown): number {
  return typeof offset === 'number' && Number.isInteger(offset) && offset > 0 ? offset : 0;
}

export interface RecordDecisionRequest {
  projectId?: string;
  sessionId?: string;
  /** Connection scope for per-connection session attribution (no global fallback). */
  connectionId?: string;
  actor?: string; // keys the session lookup when the call has no connection id
  /** The call's identity. With it the INSERT and its op_events row commit together; without it the legacy pool INSERT runs, counted. */
  call?: CallContext;
  decisionType: DecisionType;
  title: string;
  description: string;
  rationale: string;
  problemStatement?: string;
  successCriteria?: string;
  implementationStatus?: ImplementationStatus;
  // A1: outcome fields are settable up front at record time (mirroring
  // implementationStatus). Default outcome_status stays 'unknown' in the DB if unset.
  outcomeStatus?: OutcomeStatus;
  outcomeNotes?: string;
  lessonsLearned?: string;
  alternativesConsidered?: Alternative[];
  decidedBy?: string;
  stakeholders?: string[];
  impactLevel: ImpactLevel;
  affectedComponents?: string[];
  tags?: string[];
  category?: string;
  /** Arbitrary structured annotations persisted to technical_decisions.metadata (jsonb). */
  metadata?: Record<string, any>;
  // ── THE DECISION INBOX ──────────────────────────────────
  /** Omitted -> stored as 'decided' (today's behaviour, unchanged). */
  answerStatus?: AnswerStatus;
  /** REQUIRED (non-empty) when answerStatus='open' — see validateOpenDecisionShape. */
  question?: string;
  /** REQUIRED >=2 entries when answerStatus='open' — see validateOpenDecisionShape. */
  options?: DecisionOption[];
  deadline?: string | null;
}

export interface UpdateDecisionRequest {
  decisionId: string;
  /** The call's identity. With it the UPDATE, the supersession writes and the op_events row commit together; without it the event names nobody, counted. */
  call?: CallContext;
  status?: DecisionStatus;
  outcomeStatus?: OutcomeStatus;
  outcomeNotes?: string;
  lessonsLearned?: string;
  implementationStatus?: ImplementationStatus;
  successCriteria?: string;
  problemStatement?: string;
  supersededBy?: string;
  supersededReason?: string;
  // CURATE (T1 item 5): editable core prose + tags. T1 item 6: metadata is MERGED
  // (null deletes a key), never a wholesale replace.
  title?: string;
  description?: string;
  tags?: string[];
  metadata?: Record<string, any>;
  // ── THE DECISION INBOX ──────────────────────────────────
  // Setting answerStatus='open' applies validateOpenDecisionShape against the MERGED row
  // (this call's question/options if supplied, else the EXISTING row's) — see updateDecision.
  answerStatus?: AnswerStatus;
  question?: string;
  options?: DecisionOption[];
  deadline?: string | null;
}

class DecisionsHandler {

  /**
   * Record a new technical decision
   */
  async recordDecision(request: RecordDecisionRequest): Promise<TechnicalDecision> {
    logger.info(`📝 Recording ${request.decisionType} decision: "${request.title}"`);

    try {
      const projectId = await this.ensureProjectId(request.projectId);

      // Get active session for decision tracking
      let sessionId: string | null = request.sessionId || null;
      if (!sessionId) {
        try {
          const { SessionTracker } = await import('../services/session/SessionTracker.js');
          sessionId = await SessionTracker.getActiveSession(request.connectionId, { actor: request.actor ?? request.call?.actor });
          if (sessionId) {
            logger.info(`📋 Linking decision to active session: ${sessionId.substring(0, 8)}...`);
          }
        } catch (error) {
          logger.warn('⚠️  Failed to get active session for decision', { metadata: { error } });
        }
      }
      // Observability (Phase 5, F3): decision_record writing with NO session attributed
      // (session_id NULL) — surface the attribution loss as a visible counter.
      if (!sessionId) recordWriteWithoutSession('decision_record');

      // Validate required fields
      if (!request.title?.trim()) {
        throw new Error('Decision title is required');
      }
      if (!request.description?.trim()) {
        throw new Error('Decision description is required');
      }
      if (!request.rationale?.trim()) {
        throw new Error('Decision rationale is required');
      }

      // THE DECISION INBOX INVARIANT: an OPEN decision carries
      // a question + >=2 options with pros/cons, or is refused — TYPED, naming the field,
      // BEFORE anything is written. `answerStatus` omitted skips this entirely and behaves
      // exactly as today (stored as 'decided' by the INSERT's COALESCE below).
      const answerStatus: AnswerStatus = request.answerStatus ?? 'decided';
      if (answerStatus === 'open') {
        validateOpenDecisionShape(request.question, request.options);
      }

      // Check for duplicate decisions
      const existingDecision = await this.checkForDuplicate(
        projectId,
        request.title,
        request.decisionType
      );

      if (existingDecision) {
        logger.info(`⚠️  Similar decision exists: ${existingDecision.title}`);
        // Could return warning but allow duplicate, or suggest linking
      }

      // SCOPE §3.3 — WARN AND STORE, NEVER REJECT. Placed BEFORE the embedding text is
      // built and before the INSERT (the same ordering handlers/context.ts:302 uses) so the
      // tag a caller copies out of the response is exactly the tag that was embedded and
      // stored — one normalization, not a second spelling downstream.
      const tagValidation = validateAndNormalizeTags(request.tags);
      request = { ...request, tags: tagValidation.tags };
      if (tagValidation.warnings.length > 0) {
        logger.warn(`🏷️  decision_record linking-grammar normalization: ${tagValidation.warnings.join(' ')}`);
      }

      // EMBED-ON-WRITE: generate a semantic embedding from the decision's prose,
      // mirroring context_store. Reuses the SAME local embedder + 1536 dimensions
      // contexts use (FREE — no paid API). If embedding generation fails, we degrade
      // gracefully: store the decision WITHOUT an embedding (search falls back to the
      // trgm path) rather than failing the whole record — the decision must persist.
      const embeddingText = buildDecisionEmbeddingText({
        decisionType: request.decisionType,
        title: request.title,
        description: request.description,
        rationale: request.rationale,
        problemStatement: request.problemStatement,
        successCriteria: request.successCriteria,
        tags: request.tags,
      });
      let embeddingLiteral: string | null = null;
      try {
        const embeddingResult = await embeddingService.generateEmbedding({ text: embeddingText, role: 'document' });
        embeddingLiteral = toVectorLiteral(embeddingResult.embedding);
        logger.info(`🔮 Generated decision embedding (${embeddingResult.dimensions}D, model: ${embeddingResult.model})`);
      } catch (embedError) {
        // DEGRADE + PERSIST + ALERT (unified resilience, site A). The decision
        // still persists with a NULL embedding (recoverable); onEmbedFailure makes it LOUD
        // (structured log + rate-limited chat alert) and the self-heal worker re-embeds it.
        onEmbedFailure({ table: 'technical_decisions', op: 'create', error: embedError });
      }

      // Insert decision. outcome_status COALESCEs to 'unknown' when omitted; outcome fields persist on CREATE.
      const result = await insertDecisionRow(request.call, activeEmbeddingColumn(), {
        projectId,
        sessionId,
        decisionType: request.decisionType,
        title: request.title.trim(),
        description: request.description.trim(),
        rationale: request.rationale.trim(),
        problemStatement: request.problemStatement?.trim() || null,
        successCriteria: request.successCriteria?.trim() || null,
        alternativesConsideredJson: JSON.stringify(request.alternativesConsidered || []),
        decidedBy: request.decidedBy?.trim() || null,
        stakeholders: request.stakeholders || [],
        impactLevel: request.impactLevel,
        affectedComponents: request.affectedComponents || [],
        tags: request.tags || [],
        category: request.category?.trim() || null,
        implementationStatus: request.implementationStatus || null,
        outcomeStatus: request.outcomeStatus || null,
        outcomeNotes: request.outcomeNotes?.trim() || null,
        lessonsLearned: request.lessonsLearned?.trim() || null,
        embeddingLiteral,
        // metadata: jsonb. COALESCE to '{}' when omitted so an absent metadata is an
        // empty object (matching the column default), never NULL.
        metadataJson: request.metadata ? JSON.stringify(request.metadata) : null,
        // THE DECISION INBOX. answerStatus omitted -> COALESCEs
        // to the column default 'decided' — byte-identical to pre-inbox behaviour.
        answerStatus: request.answerStatus || null,
        question: request.question?.trim() || null,
        optionsJson: request.options ? JSON.stringify(request.options) : null,
        deadline: request.deadline || null,
      });

      const decision = this.mapDatabaseRowToDecision(result.rows[0]);

      // DECLARED LIMBS: materialise the limbs this decision declares, from
      // the row as WRITTEN. A decision IS a limb root, so it always declares at least itself.
      // Degrades on error — never fails the write; see declaredLimbs.ts.
      await persistDeclaredLimbsForRow('decision', result.rows[0]);

      // TS004-1: Update session activity after decision recording
      if (request.sessionId) {
        const { SessionTracker } = await import('../services/session/SessionTracker.js');
        await SessionTracker.updateSessionActivity(request.sessionId);
      }

      // SCOPE §3.3: the warning rides back to the CALLER, not just to a server log. A
      // warning only an operator sees is one the tag's author never reads, and the author is
      // the only person who can fix the tag.
      const decisionSpellingWarnings = await tagSpellingWriteWarnings(
        tagValidation.tags, decision.projectId, db,
      );
      const decisionTagWarnings = [...tagValidation.warnings, ...decisionSpellingWarnings];
      if (decisionTagWarnings.length > 0) decision.tagWarnings = decisionTagWarnings;

      logger.info(`✅ Decision recorded: ${decision.id.substring(0, 8)}...`);
      logger.info(`🎯 Impact: ${decision.impactLevel} | Type: ${decision.decisionType}`);
      logger.info(`📊 Alternatives considered: ${decision.alternativesConsidered.length}`);

      // Log the decision creation event
      await logDecisionEvent(decision.id, 'recorded', {
        decision_type: decision.decisionType,
        title: decision.title,
        impact_level: decision.impactLevel,
        affected_components: decision.affectedComponents,
        alternatives_count: decision.alternativesConsidered.length,
        tags: decision.tags,
        has_problem_statement: !!decision.problemStatement,
        has_success_criteria: !!decision.successCriteria
      });

      // BL-9 POST-STORE BELIEF HOOK — the decision is now COMMITTED. Trigger belief
      // adjudication in the BACKGROUND: NON-BLOCKING (returns immediately, never awaited),
      // FAIL-SAFE (wrapped — a belief error never touches this store), CONCURRENCY-BOUNDED
      // (serial worker, embedder-priority) and FLAG-GATED (no-op when MANDREL_BELIEF_ENABLED=
      // false). FORWARD-ONLY: only this new write fires it. EMBEDDING GUARD: a decision may be
      // stored WITHOUT an embedding (embed-on-write degrades gracefully), and findCandidates
      // no-ops on a null embedding anyway — so we skip the enqueue entirely when there is no
      // embedding, avoiding a queue slot that would only find zero candidates.
      if (embeddingLiteral !== null) {
        triggerBeliefAdjudication({
          id: decision.id,
          type: 'decision',
          projectId: decision.projectId,
          content: decision.rationale,
          createdAt: decision.decisionDate,
        });
      }

      return decision;

    } catch (error) {
      // TYPED REFUSAL PASS-THROUGH: DecisionOpenValidationError must survive intact
      // (instanceof-checkable by the route, per taskPunchCompleteness.ts's PunchIncompleteError
      // precedent) — wrapping it in a generic Error below would erase `.code`/`.field` and turn
      // a typed, field-naming refusal back into an opaque one.
      if (error instanceof DecisionOpenValidationError) throw error;
      logger.error('❌ Failed to record decision', error as Error);
      throw new Error(`Decision recording failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Update an existing decision (status, outcomes, lessons learned)
   */
  async updateDecision(request: UpdateDecisionRequest): Promise<TechnicalDecision> {
    logger.info(`📝 Updating decision: ${request.decisionId.substring(0, 8)}...`);

    try {
      // THE DECISION INBOX INVARIANT, ON UPDATE TOO: setting
      // answerStatus='open' applies the SAME validateOpenDecisionShape predicate — but against
      // the MERGED row, not just this call's own fields. A caller moving an already-fleshed-out
      // decision to 'open' with `{answerStatus:'open'}` alone must succeed if question/options
      // were set on an EARLIER call and still live on the row (same "evaluated against the
      // merged state" discipline taskPunchCompleteness.ts uses for stage='ready'). Runs BEFORE
      // any UPDATE fields are built — a refusal here writes nothing.
      if (request.answerStatus === 'open') {
        let effectiveQuestion = request.question;
        let effectiveOptions = request.options;
        if (effectiveQuestion === undefined || effectiveOptions === undefined) {
          const current = await readDecisionOpenShape(db, request.decisionId);
          if (current.rows.length === 0) {
            throw new Error(`Decision ${request.decisionId} not found`);
          }
          if (effectiveQuestion === undefined) effectiveQuestion = current.rows[0].question;
          if (effectiveOptions === undefined) {
            const rawOptions = current.rows[0].options;
            effectiveOptions = (typeof rawOptions === 'string' ? JSON.parse(rawOptions) : rawOptions) || [];
          }
        }
        validateOpenDecisionShape(effectiveQuestion, effectiveOptions);
      }

      // Build dynamic update query
      const updateFields: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      // STATUS — ONE effective status, at most ONE `status =` fragment (a second would be
      // Postgres "multiple assignments"). supersededBy implies 'superseded' (the supersession
      // repo writes it); a conflicting explicit status is rejected loudly.
      const supersedes = request.supersededBy !== undefined;
      await refuseSupersededWithoutReplacement(db, request);
      let effectiveStatus: DecisionStatus | undefined = request.status;
      if (supersedes) {
        if (request.status !== undefined && request.status !== 'superseded') {
          throw new Error(
            `Conflicting update: supersededBy implies status='superseded', but ` +
            `status='${request.status}' was also requested. Omit status (it is ` +
            `implied) or pass status='superseded'.`
          );
        }
        effectiveStatus = 'superseded';
      }
      // With supersededBy the status is written by the supersession repo, not here.
      if (effectiveStatus !== undefined && !supersedes) {
        updateFields.push(`status = $${paramIndex}`);
        values.push(effectiveStatus);
        paramIndex++;
      }

      if (request.outcomeStatus !== undefined) {
        updateFields.push(`outcome_status = $${paramIndex}`);
        values.push(request.outcomeStatus);
        paramIndex++;
      }

      if (request.outcomeNotes !== undefined) {
        updateFields.push(`outcome_notes = $${paramIndex}`);
        values.push(request.outcomeNotes);
        paramIndex++;
      }

      if (request.lessonsLearned !== undefined) {
        updateFields.push(`lessons_learned = $${paramIndex}`);
        values.push(request.lessonsLearned);
        paramIndex++;
      }

      if (request.implementationStatus !== undefined) {
        updateFields.push(`implementation_status = $${paramIndex}`);
        values.push(request.implementationStatus);
        paramIndex++;
      }

      if (request.successCriteria !== undefined) {
        updateFields.push(`success_criteria = $${paramIndex}`);
        values.push(request.successCriteria);
        paramIndex++;
      }

      if (request.problemStatement !== undefined) {
        updateFields.push(`problem_statement = $${paramIndex}`);
        values.push(request.problemStatement);
        paramIndex++;
      }

      if (request.supersededReason !== undefined) {
        updateFields.push(`superseded_reason = $${paramIndex}`);
        values.push(request.supersededReason);
        paramIndex++;
      }

      // CURATE (T1 item 5): edit core prose + tags after the fact.
      if (request.title !== undefined) {
        updateFields.push(`title = $${paramIndex}`);
        values.push(request.title.trim());
        paramIndex++;
      }
      if (request.description !== undefined) {
        updateFields.push(`description = $${paramIndex}`);
        values.push(request.description.trim());
        paramIndex++;
      }
      // SCOPE §3.3 on the UPDATE path too. `decision_update` REPLACES the tag set, so a
      // re-tag can break a thread with a malformed join key exactly as a create can; guarding
      // only the create surface would fix the reported half of the class and leave the other
      // half open (CLASSES.md C5: if you fixed one path, show the others).
      let updateTagWarnings: string[] = [];
      if (request.tags !== undefined) {
        const v = validateAndNormalizeTags(request.tags);
        updateTagWarnings = v.warnings;
        if (v.warnings.length > 0) {
          logger.warn(`🏷️  decision_update linking-grammar normalization: ${v.warnings.join(' ')}`);
        }
        updateFields.push(`tags = $${paramIndex}`);
        values.push(v.tags);
        paramIndex++;
      }
      // METADATA MERGE (T1 item 6): shallow-merge incoming over existing in SQL (atomic);
      // explicit null deletes that key. Never a wholesale replace.
      if (request.metadata !== undefined) {
        const merge = metadataMergeSql('metadata', paramIndex, request.metadata);
        updateFields.push(`metadata = ${merge.expr}`);
        values.push(...merge.params);
        paramIndex += merge.params.length;
      }

      // THE DECISION INBOX. Validated (when transitioning to
      // 'open') above, before any field was built.
      if (request.answerStatus !== undefined) {
        updateFields.push(`answer_status = $${paramIndex}`);
        values.push(request.answerStatus);
        paramIndex++;
      }
      if (request.question !== undefined) {
        updateFields.push(`question = $${paramIndex}`);
        values.push(request.question);
        paramIndex++;
      }
      if (request.options !== undefined) {
        updateFields.push(`options = $${paramIndex}::jsonb`);
        values.push(JSON.stringify(request.options));
        paramIndex++;
      }
      if (request.deadline !== undefined) {
        updateFields.push(`deadline = $${paramIndex}`);
        values.push(request.deadline);
        paramIndex++;
      }

      if (updateFields.length === 0 && !supersedes) {
        throw new Error('No update fields provided');
      }

      updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
      values.push(request.decisionId);

      const applyGenericUpdate = async (q: Queryable) => {
        const res = await updateDecisionReturning(q, { setClauses: updateFields, values, idParamIndex: paramIndex });
        if (res.rows.length === 0) throw new Error(`Decision ${request.decisionId} not found`);
        return res;
      };

      // ONE unit of work: this call's UPDATE and, when it names supersededBy or moves status out
      // of 'superseded', the pointer and edge writes, then one op_events row. A refused edge
      // throws SupersessionRefusedError and nothing is written.
      const outcome = await writeDecisionUpdate(request.call, {
        decisionId: request.decisionId,
        supersededBy: supersedes ? request.supersededBy : undefined,
        movesOutOfSuperseded: !supersedes && request.status !== undefined && request.status !== 'superseded',
        applyGenericUpdate,
      });
      const supersessionEdgeCreated = outcome.supersessionEdgeCreated;
      const result = { rows: [outcome.row] };

      const decision = this.mapDatabaseRowToDecision(result.rows[0]);
      decision.supersessionEdgeCreated = supersessionEdgeCreated;

      // DECLARED LIMBS: RE-DERIVE unconditionally from the UPDATED row —
      // never gated on which fields the caller happened to touch. `updateDecision` can edit
      // title, description, problem_statement and tags, all of which feed the derivation;
      // an enumerated predicate here is the drift this re-derivation exists to prevent.
      await persistDeclaredLimbsForRow('decision', result.rows[0]);

      // RE-EMBED ON TEXT CHANGE: if any field that feeds the embedding text changed,
      // regenerate the embedding from the UPDATED row so semantic search stays in sync.
      // T1 item 5 added title/description/tags as editable — those ALSO feed
      // buildDecisionEmbeddingText, so include them in the trigger (previously only
      // problem_statement/success_criteria could change). Best-effort: a failure leaves
      // the prior embedding intact and never fails the update.
      const textChanged =
        request.problemStatement !== undefined || request.successCriteria !== undefined ||
        request.title !== undefined || request.description !== undefined ||
        request.tags !== undefined;
      if (textChanged) {
        try {
          const row = result.rows[0];
          const embeddingText = buildDecisionEmbeddingText({
            decisionType: row.decision_type,
            title: row.title,
            description: row.description,
            rationale: row.rationale,
            problemStatement: row.problem_statement,
            successCriteria: row.success_criteria,
            tags: row.tags,
          });
          const embeddingResult = await embeddingService.generateEmbedding({ text: embeddingText, role: 'document' });
          await setDecisionEmbedding(db, activeEmbeddingColumn(), toVectorLiteral(embeddingResult.embedding), decision.id);
          logger.info(`🔮 Re-embedded decision ${decision.id.substring(0, 8)}... after text change`);
        } catch (embedError) {
          // DEGRADE + ALERT (unified resilience, site B). The update already
          // succeeded; the prior embedding is retained. onEmbedFailure logs + rate-limited-alerts;
          // the self-heal worker only re-embeds NULL rows, so a retained-prior row is untouched
          // by it (this row stays searchable on its previous vector until the next edit).
          onEmbedFailure({ table: 'technical_decisions', op: 'update', recordId: decision.id, error: embedError });
        }
      }

      logger.info(`✅ Decision updated: ${decision.status} | Outcome: ${decision.outcomeStatus}`);
      
      // Log the decision update event
      await logDecisionEvent(decision.id, 'updated', {
        status: decision.status,
        outcome_status: decision.outcomeStatus,
        outcome_notes: decision.outcomeNotes,
        lessons_learned: decision.lessonsLearned,
        superseded_by: decision.supersededBy,
        superseded_reason: decision.supersededReason,
        update_fields: Object.keys(request).filter(k => k !== 'decisionId' && request[k as keyof typeof request] !== undefined)
      });

      // SCOPE §3.3: surface the re-tag's warnings to the caller as well as the log.
      if (updateTagWarnings.length > 0) decision.tagWarnings = updateTagWarnings;

      return decision;

    } catch (error) {
      // TYPED REFUSAL PASS-THROUGH — see the matching comment in recordDecision.
      if (error instanceof DecisionOpenValidationError || error instanceof SupersessionRefusedError) throw error;
      logger.error('❌ Failed to update decision', error as Error);
      throw new Error(`Decision update failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * decision_answer: pick an option on an open/discussing
   * decision. Sets chosen/answered_at/answered_by, flips answer_status to 'decided', and
   * folds every NON-chosen option into `alternatives_considered` — {name:label, pros, cons,
   * reasonRejected: note ?? 'not chosen'} — so the existing learning loop (record ->
   * evaluate) keeps working on answered decisions exactly as it does on decisions answered
   * the old way (alternativesConsidered supplied at record time). Alternatives already on
   * the row (e.g. supplied at record time alongside `options`) are PRESERVED — the fold
   * APPENDS to them, it never overwrites (round-2 critic T1).
   *
   * Refused (row UNCHANGED, nothing written, no event) when: the decision is already `decided`, or
   * `option` matches none of this row's `options[].key`. The `WHERE answer_status <> 'decided'`
   * guard closes the race with a concurrent answer: zero rows matched = refused as already decided.
   * With a CallContext the UPDATE and its op_events row commit together (services/decisionAnswerUow).
   */
  async answerDecision(
    decisionId: string,
    option: string,
    note: string | undefined,
    answeredBy: string | null | undefined, route?: ArchiveRouteContext,
  ): Promise<TechnicalDecision> {
    logger.info(`📥 Answering decision: ${decisionId.substring(0, 8)}... (option: ${option})`);

    const current = await readDecisionForAnswer(db, decisionId);
    if (current.rows.length === 0) {
      throw new Error(`Decision ${decisionId} not found`);
    }
    if (current.rows[0].answer_status === 'decided') {
      throw new DecisionInboxActionError(
        'DECISION_ALREADY_DECIDED',
        `Decision ${decisionId} is already decided — refusing to answer again.`
      );
    }
    const rawOptions = current.rows[0].options;
    const options: DecisionOption[] = (typeof rawOptions === 'string' ? JSON.parse(rawOptions) : rawOptions) || [];
    const chosenOption = options.find((o) => o.key === option);
    if (!chosenOption) {
      throw new DecisionInboxActionError(
        'DECISION_UNKNOWN_OPTION',
        `Unknown option "${option}" on decision ${decisionId} — valid keys: ${options.map((o) => o.key).join(', ') || '(none)'}.`
      );
    }

    const rawExistingAlternatives = current.rows[0].alternatives_considered;
    const existingAlternatives: Alternative[] =
      (typeof rawExistingAlternatives === 'string' ? JSON.parse(rawExistingAlternatives) : rawExistingAlternatives) || [];

    const trimmedNote = note?.trim() || null;
    const reasonRejected = trimmedNote || 'not chosen';
    // PRESERVE, THEN APPEND (round-2 critic T1): whatever was already on the row stays
    // exactly as-is, in order; the non-chosen options from THIS answer are folded in after.
    const alternativesConsidered: Alternative[] = [
      ...existingAlternatives,
      ...options
        .filter((o) => o.key !== option)
        .map((o) => ({ name: o.label, pros: o.pros, cons: o.cons, reasonRejected })),
    ];

    const row = await runDecisionInboxWrite(db, 'decision_answer', archiveCallOf(route), (q) => answerDecisionRow(q, {
      decisionId,
      option,
      answeredBy: answeredBy || null,
      note: trimmedNote,
      alternativesConsideredJson: JSON.stringify(alternativesConsidered),
    }));
    if (!row) {
      throw new DecisionInboxActionError(
        'DECISION_ALREADY_DECIDED',
        `Decision ${decisionId} is already decided — refusing to answer again.`
      );
    }

    const decision = this.mapDatabaseRowToDecision(row);
    await persistDeclaredLimbsForRow('decision', row);
    await logDecisionEvent(decision.id, 'answered', {
      option, chosen: decision.chosen, answered_by: decision.answeredBy,
      alternatives_count: decision.alternativesConsidered.length,
    });
    logger.info(`✅ Decision answered: ${decision.id.substring(0, 8)}... chose "${option}"`);
    return decision;
  }

  /**
   * decision_discuss: the escape hatch — kick an open decision
   * back for more context instead of picking an option. Sets answer_status='discussing' and
   * APPENDS `note` to `answer_note` (existing note, if any, is preserved above the new one —
   * discuss is a log, not a replace). Refused (row unchanged) once the decision is already
   * `decided` — you cannot discuss your way out of a choice that's already been made.
   */
  async discussDecision(decisionId: string, note: string | undefined, route?: ArchiveRouteContext): Promise<TechnicalDecision> {
    logger.info(`💬 Discussing decision: ${decisionId.substring(0, 8)}...`);

    const current = await readDecisionForDiscuss(db, decisionId);
    if (current.rows.length === 0) {
      throw new Error(`Decision ${decisionId} not found`);
    }
    if (current.rows[0].answer_status === 'decided') {
      throw new DecisionInboxActionError(
        'DECISION_ALREADY_DECIDED',
        `Decision ${decisionId} is already decided — refusing to reopen for discussion.`
      );
    }

    const trimmedNote = note?.trim() || null;
    const existingNote: string | null = current.rows[0].answer_note ?? null;
    const mergedNote = trimmedNote
      ? (existingNote ? `${existingNote}\n${trimmedNote}` : trimmedNote)
      : existingNote;

    const row = await runDecisionInboxWrite(db, 'decision_discuss', archiveCallOf(route), (q) => discussDecisionRow(q, decisionId, mergedNote));
    if (!row) {
      throw new DecisionInboxActionError(
        'DECISION_ALREADY_DECIDED',
        `Decision ${decisionId} is already decided — refusing to reopen for discussion.`
      );
    }

    const decision = this.mapDatabaseRowToDecision(row);
    await logDecisionEvent(decision.id, 'discussed', { note: trimmedNote });
    logger.info(`✅ Decision moved to discussing: ${decision.id.substring(0, 8)}...`);
    return decision;
  }

  /**
   * Search technical decisions with various filters
   */
  async searchDecisions(request: SearchDecisionsRequest): Promise<TechnicalDecision[]> {
    logger.info(`🔍 Searching decisions...`);

    try {
      const projectId = await this.ensureProjectId(request.projectId);

      // SEMANTIC SEARCH (mirrors context_search): when a free-text query is given,
      // rank by vector similarity `1 - (embedding <=> queryVec)` instead of plain
      // text matching, so a semantically-equivalent query surfaces the right
      // decision even with zero literal word overlap (the eval's failing case).
      //
      // The text/trgm signal is BLENDED in as a fallback so:
      //   - un-embedded rows (legacy, pre-backfill) still match on their text, and
      //   - an exact literal hit isn't demoted by a slightly-lower cosine score.
      // A row with NEITHER signal (no embedding AND no text match) is excluded —
      // same effect as the old ILIKE filter, so we never flood results with noise.
      const isSemantic = !!(request.query && request.query.trim() && request.query !== '*');

      let queryEmbeddingLiteral: string | null = null;
      if (isSemantic) {
        try {
          const queryEmbedding = await embeddingService.generateEmbedding({ text: request.query!.trim(), role: 'query' });
          queryEmbeddingLiteral = toVectorLiteral(queryEmbedding.embedding);
        } catch (embedError) {
          // Degrade to pure text matching if the embedder is unavailable.
          logger.warn('⚠️  Failed to embed decision search query — falling back to text matching', {
            metadata: { message: (embedError as Error)?.message }
          });
        }
      }

      // SINGLE SOURCE OF TRUTH for the filter set: the page read and countDecisions() both
      // run the shared builder in repos/decisionSearchRepo, so `total` can never drift from
      // the page's filter set.
      //
      // AMBIGUITY CAP: an ambiguous (non-full-UUID) id-prefix query can admit many rows via
      // the id-prefix OR-clause; its page is capped (mirrors the resolver's LIMIT 25 guard) so
      // an absurdly short prefix can't pull unbounded rows. A full-UUID or non-id query keeps
      // the caller's requested limit.
      const offset = normalizeOffset(request.offset);
      const rows = await searchDecisionRows(
        db, request, projectId, queryEmbeddingLiteral,
        capSearchLimit(request.query, request.limit || 20), offset
      );
      const decisions = rows.map(row => {
        const decision = this.mapDatabaseRowToDecision(row);
        // Surface the similarity/relevance the row ranked on (0–100), consistent
        // with context_search. Only present on semantic searches.
        if (row.search_score !== undefined && row.search_score !== null) {
          const s = parseFloat(row.search_score);
          decision.similarity = Number.isFinite(s)
            ? Math.round(Math.max(0, Math.min(1, s)) * 100 * 10) / 10
            : undefined;
        }
        return decision;
      });

      logger.info(`✅ Found ${decisions.length} matching decisions${isSemantic ? ' (semantic ranking)' : ''}`);
      
      // Log the search event
      await logEvent({
        actor: 'ai',
        event_type: 'decision_search',
        payload: {
          filters: {
            decisionType: request.decisionType,
            status: request.status,
            outcomeStatus: request.outcomeStatus,
            // the new filter + page window are logged alongside the others, so
            // the event log records the ACTUAL query that ran (an unlogged filter makes a
            // logged result count unexplainable after the fact).
            implementationStatus: request.implementationStatus,
            answerStatus: request.answerStatus,
            impactLevel: request.impactLevel,
            component: request.component,
            tags: request.tags,
            query: request.query,
            dateFrom: request.dateFrom,
            dateTo: request.dateTo,
            limit: request.limit,
            offset,
            sortDirection: request.sortDirection
          },
          results_count: decisions.length
        },
        status: 'closed',
        tags: ['decision', 'search']
      });
      
      return decisions;

    } catch (error) {
      logger.error('❌ Failed to search decisions', error as Error);
      throw new Error(`Decision search failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }


  /**
   * COUNT of ALL decisions matching the SAME filter set as searchDecisions(), with NO
   * page LIMIT — this is what the route surfaces as `total`. Reuses the
   * shared buildDecisionFilterQuery() so the count can never drift from the page's
   * filter set, then wraps the filtered inner query in COUNT(*).
   *
   * Passes a null embedding literal on purpose: COUNT needs only the WHERE clause (the
   * semantic score column is paging/ranking sugar that COUNT ignores), so it skips the
   * embedder round-trip entirely. The WHERE clause is identical whether or not a query
   * embedding was generated, so the count matches the page's filter set exactly.
   */
  async countDecisions(request: SearchDecisionsRequest): Promise<number> {
    const projectId = await this.ensureProjectId(request.projectId);
    return countDecisionRows(db, request, projectId);
  }

  /**
   * Fetch a SINGLE decision by its id with FULL detail (all fields, incl. the
   * learning-loop outcome fields). Mirrors context_search's `id` direct-lookup idiom:
   * a precise by-id read that bypasses semantic search entirely, so the GAP1 Evaluator
   * (and any tool-only agent) can pull one decision's complete outcome record without
   * re-running a fuzzy query.
   *
   * Returns null when no row matches the id — the route turns that into an actionable
   * not-found error. `projectId`, when supplied, scopes the lookup (defence in depth
   * for multi-project callers); omit it to look the decision up by id alone.
   */
  async getDecisionById(decisionId: string, projectId?: string): Promise<TechnicalDecision | null> {
    logger.info(`🔎 Fetching decision by id: ${decisionId.substring(0, 8)}...`);

    const result = await getDecisionRowById(db, decisionId, projectId);
    if (result.rows.length === 0) {
      return null;
    }
    return this.mapDatabaseRowToDecision(result.rows[0]);
  }

  /**
   * Get decisions affecting a specific component
   */
  async getDecisionsForComponent(component: string, projectId?: string): Promise<TechnicalDecision[]> {
    logger.info(`🎯 Getting decisions for component: ${component}`);

    return await this.searchDecisions({
      projectId,
      component,
      status: 'active',
      limit: 10
    });
  }

  /**
   * Get recent decisions (last 30 days)
   */
  async getRecentDecisions(projectId?: string, limit: number = 10): Promise<TechnicalDecision[]> {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    return await this.searchDecisions({
      projectId,
      dateFrom: thirtyDaysAgo,
      limit
    });
  }

  /**
   * Get decision statistics for a project.
   *
   * ARCHIVED ROWS ARE EXCLUDED BY DEFAULT — the SAME semantics, and the
   * SAME param name, as decision_search's `includeArchived`. Before this fix, stats
   * counted archived (soft-deleted) rows while decision_search excluded them, so the two
   * public tools reported different totals for the same corpus (measured on prod
   * 2026-07-30: stats 556 / search 127 — a 4.4x split, with nothing saying which was
   * authoritative). This is the same defect that earlier task already closed for
   * task_progress_summary vs task_list; decisions was the remaining instance.
   *
   * EVERY breakdown takes the filter, not just the total — a partial fix that left
   * by_project counting archived would be the same bug in a smaller hat. That includes
   * the two GLOBAL (cross-project) aggregates, decisionsByProject and totalProjects: an
   * all-archived project must not keep appearing in the project breakdown.
   *
   * outcomeSuccess is computed over the SAME filtered population, which is the point —
   * the rate's denominator was full of machine-minted records that had just been
   * archived, and the metric could not see it (an earlier decision item 3).
   */
  async getDecisionStats(projectId?: string, includeArchived: boolean = false): Promise<{
    totalDecisions: number;
    decisionsByType: Record<string, number>;
    decisionsByStatus: Record<string, number>;
    decisionsByImpact: Record<string, number>;
    /**
     * BUILD-LIFECYCLE breakdown — decisions grouped by
     * implementation_status. Same shape as decisionsByStatus / decisionsByImpact (a
     * value → count map), NOT a new response shape.
     *
     * IT SUMS TO totalDecisions, deliberately: unlike the `outcomes` query below (which
     * excludes 'unknown' because it feeds a success RATE), this one applies no value filter,
     * and every row that satisfies the project predicate is counted — the column is
     * NOT-NULL-defaulted to 'planned'. A breakdown that quietly dropped a bucket is how you
     * get a number that reads like a total and is not one. A NULL from a legacy row
     * (pre-default) lands in the '(unset)' key rather than vanishing.
     */
    decisionsByImplementationStatus: Record<string, number>;
    decisionsByProject: Record<string, number>;
    outcomeSuccess: number;
    recentActivity: number;
    totalProjects: number;
  }> {
    const actualProjectId = await this.ensureProjectId(projectId);

    // SOFT-DELETE. ONE predicate, built ONCE and interpolated into every
    // aggregate below, so a breakdown cannot be added later that silently forgets it — the
    // same single-source shape tasks.ts uses for task_progress_summary. It is a CONSTANT
    // (no caller input reaches it); the `td.` variant exists only because the by-project
    // aggregate joins and needs the qualified column.
    const [total, byType, byStatus, byImpact, byImplStatus, outcomes, recent, byProject, projectCount] = await Promise.all([
      countDecisionsInProject(db, actualProjectId, includeArchived),
      countDecisionsByType(db, actualProjectId, includeArchived),
      countDecisionsByStatus(db, actualProjectId, includeArchived),
      countDecisionsByImpact(db, actualProjectId, includeArchived),
      // NO value filter, so this sums to totalDecisions; lifecycle order comes from the vocabulary.
      countDecisionsByImplementationStatus(db, actualProjectId, includeArchived, IMPLEMENTATION_STATUSES),
      countDecisionOutcomes(db, actualProjectId, includeArchived),
      countRecentDecisions(db, actualProjectId, includeArchived),
      countDecisionsByProject(db, includeArchived),
      countProjectsWithDecisions(db, includeArchived),
    ]);

    const decisionsByType: Record<string, number> = {};
    byType.rows.forEach(row => {
      decisionsByType[row.decision_type] = parseInt(row.count);
    });

    const decisionsByStatus: Record<string, number> = {};
    byStatus.rows.forEach(row => {
      decisionsByStatus[row.status] = parseInt(row.count);
    });

    const decisionsByImpact: Record<string, number> = {};
    byImpact.rows.forEach(row => {
      decisionsByImpact[row.impact_level] = parseInt(row.count);
    });

    // BUILD-LIFECYCLE breakdown. A NULL implementation_status (only reachable
    // on a legacy row written before the column default) is keyed '(unset)' rather than
    // dropped, so the buckets still sum to totalDecisions.
    const decisionsByImplementationStatus: Record<string, number> = {};
    byImplStatus.rows.forEach(row => {
      decisionsByImplementationStatus[row.implementation_status ?? '(unset)'] = parseInt(row.count);
    });

    const decisionsByProject: Record<string, number> = {};
    byProject.rows.forEach(row => {
      decisionsByProject[row.project_name] = parseInt(row.count);
    });

    // Calculate success rate
    let totalOutcomes = 0;
    let successfulOutcomes = 0;
    outcomes.rows.forEach(row => {
      const count = parseInt(row.count);
      totalOutcomes += count;
      if (row.outcome_status === 'successful') {
        successfulOutcomes += count;
      }
    });

    const outcomeSuccess = totalOutcomes > 0 ? Math.round((successfulOutcomes / totalOutcomes) * 100) : 0;

    return {
      totalDecisions: parseInt(total.rows[0].count),
      decisionsByType,
      decisionsByStatus,
      decisionsByImpact,
      decisionsByImplementationStatus,
      decisionsByProject,
      outcomeSuccess,
      recentActivity: parseInt(recent.rows[0].count),
      totalProjects: parseInt(projectCount.rows[0].count)
    };
  }

  /**
   * Generate a decision report for a component or time period
   */
  async generateDecisionReport(
    component?: string, 
    projectId?: string, 
    timeframe?: 'week' | 'month' | 'quarter'
  ): Promise<{
    summary: string;
    keyDecisions: TechnicalDecision[];
    impacts: string[];
    recommendations: string[];
  }> {
    logger.info(`📊 Generating decision report...`);

    const actualProjectId = await this.ensureProjectId(projectId);
    let decisions: TechnicalDecision[] = [];

    if (component) {
      decisions = await this.getDecisionsForComponent(component, actualProjectId);
    } else if (timeframe) {
      const days = timeframe === 'week' ? 7 : timeframe === 'month' ? 30 : 90;
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - days);
      
      decisions = await this.searchDecisions({
        projectId: actualProjectId,
        dateFrom: startDate,
        limit: 50
      });
    } else {
      decisions = await this.searchDecisions({
        projectId: actualProjectId,
        limit: 20
      });
    }

    // Analyze decisions for report
    const highImpact = decisions.filter(d => d.impactLevel === 'high' || d.impactLevel === 'critical');
    const successful = decisions.filter(d => d.outcomeStatus === 'successful');
    const failed = decisions.filter(d => d.outcomeStatus === 'failed');

    const summary = `Found ${decisions.length} decisions${component ? ` affecting ${component}` : ''}. ` +
                   `${highImpact.length} high/critical impact decisions. ` +
                   `Success rate: ${successful.length}/${decisions.length} evaluated decisions.`;

    const impacts = [
      ...new Set(decisions.flatMap(d => d.affectedComponents))
    ].slice(0, 10);

    const recommendations = [];
    if (failed.length > successful.length) {
      recommendations.push('Consider reviewing recent decisions - higher failure rate detected');
    }
    if (decisions.some(d => d.outcomeStatus === 'unknown')) {
      recommendations.push('Update outcome status for recent decisions to track effectiveness');
    }
    if (highImpact.length > decisions.length * 0.5) {
      recommendations.push('High concentration of critical decisions - consider breaking down large changes');
    }

    return {
      summary,
      keyDecisions: highImpact.slice(0, 10),
      impacts,
      recommendations
    };
  }

  /**
   * Private helper methods
   */

  private async ensureProjectId(projectId?: string): Promise<string> {
    if (projectId) {
      return projectId;
    }

    // PROJECT-SCOPE: effective — same last-resort write scope as handlers/context.ts.
    const currentProject = await projectHandler.getCurrentProjectResolved();
    
    if (currentProject) {
      return currentProject.id;
    }

    throw new Error(noCurrentProjectMessage());
  }

  private async checkForDuplicate(
    projectId: string, 
    title: string, 
    decisionType: DecisionType
  ): Promise<TechnicalDecision | null> {
    const result = await findSimilarDecision(db, projectId, decisionType, title);

    if (result.rows.length > 0) {
      return this.mapDatabaseRowToDecision(result.rows[0]);
    }
    
    return null;
  }

  private mapDatabaseRowToDecision(row: any): TechnicalDecision {
    return {
      id: row.id,
      projectId: row.project_id,
      sessionId: row.session_id,
      decisionType: row.decision_type,
      title: row.title,
      description: row.description,
      rationale: row.rationale,
      problemStatement: row.problem_statement,
      successCriteria: row.success_criteria,
      alternativesConsidered: typeof row.alternatives_considered === 'string' 
        ? JSON.parse(row.alternatives_considered) 
        : row.alternatives_considered,
      decisionDate: row.decision_date,
      decidedBy: row.decided_by,
      stakeholders: row.stakeholders || [],
      status: row.status,
      supersededBy: row.superseded_by,
      supersededDate: row.superseded_date,
      supersededReason: row.superseded_reason,
      impactLevel: row.impact_level,
      affectedComponents: row.affected_components || [],
      tags: row.tags || [],
      category: row.category,
      outcomeStatus: row.outcome_status,
      outcomeNotes: row.outcome_notes,
      lessonsLearned: row.lessons_learned,
      implementationStatus: row.implementation_status,
      // metadata jsonb → object (default {} when null). Mirrors tasks.mapTask.
      metadata: row.metadata || {},
      // SOFT-DELETE stamp, absent-when-absent: only a projection that selected
      // the column carries the key, so an includeArchived read can tell which rows are archived.
      ...('archived_at' in row ? { archivedAt: row.archived_at } : {}),
      // THE DECISION INBOX (migration 104).
      answerStatus: row.answer_status,
      question: row.question ?? null,
      options: (typeof row.options === 'string' ? JSON.parse(row.options) : row.options) || [],
      chosen: row.chosen ?? null,
      answeredAt: row.answered_at ?? null,
      answeredBy: row.answered_by ?? null,
      answerNote: row.answer_note ?? null,
      deadline: row.deadline ?? null,
    };
  }

  /**
   * SOFT-DELETE / ARCHIVE a decision. Sets archived_at = now(), SCOPED to
   * `projectId` (cannot archive another project's decision). REVERSIBLE — the row is NOT
   * hard-deleted; it stays in the table and disappears only from the DEFAULT
   * decision_search (which filters archived_at IS NULL). Idempotent. `decisionId` is a
   * full UUID (short-id resolution happens in the route before this is called).
   */
  async archiveDecision(decisionId: string, projectId: string, routeContext?: ArchiveRouteContext): Promise<DecisionArchiveResult> {
    return archiveDecisionOp(db, decisionId, projectId, routeContext);
  }

  /**
   * RESTORE (un-archive) a decision. Clears archived_at back to NULL,
   * project-scoped. Idempotent. Mirror of archiveDecision.
   */
  async restoreDecision(decisionId: string, projectId: string, routeContext?: ArchiveRouteContext): Promise<DecisionArchiveResult> {
    return restoreDecisionOp(db, decisionId, projectId, routeContext);
  }
}

export type { DecisionArchiveResult };

// Export singleton instance
export const decisionsHandler = new DecisionsHandler();
