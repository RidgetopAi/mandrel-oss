import { z } from 'zod';
import { DECISION_STATUSES, IMPLEMENTATION_STATUSES, OUTCOME_STATUSES, ANSWER_STATUSES } from '../decisionVocab.js';
import { cap, transientCap } from '../fieldLimits.js';
import { artifactFreeText, baseLimit, baseMetadata, baseTagsFilter, baseTagsWrite, coercedBoolean, coercedInt, linksParam, uuidOrShortId } from './primitives.js';

// Technical Decision learning-loop enums — DERIVED from the single-source domain
// (config/decisionVocab.ts) so the zod validator, the TS union in handlers/decisions.ts,
// the model-facing prose in opRegistry, AND the DB CHECK constraints on
// technical_decisions can never drift (same pattern as edgeTypeEnum
// above). Reused by record + update + SEARCH so all three tools share one definition.
export const outcomeStatusEnum = z.enum(OUTCOME_STATUSES as unknown as [string, ...string[]]);
export const implementationStatusEnum = z.enum(IMPLEMENTATION_STATUSES as unknown as [string, ...string[]]);
// THE DECISION INBOX — a FOURTH status column,
// derived from config/decisionVocab.ts exactly like the two above so the validator, the DB
// CHECK (migration 104), and the opRegistry prose cannot drift apart.
export const answerStatusEnum = z.enum(ANSWER_STATUSES as unknown as [string, ...string[]]);

/**
 * One `options[]` entry on an open decision. SHAPE only — the BUSINESS rule ("an open
 * decision needs >=2 options, each with >=1 pro and >=1 con") is a TYPED refusal enforced by
 * handlers/decisions.ts (validateOpenDecisionShape), not here: zod .parse() failures are
 * generic, and the punch specifically requires a refusal that NAMES the field. pros/cons
 * default to `[]` (never undefined) so that predicate can test `.length === 0` uniformly.
 * BOUNDARY HYGIENE (an earlier task precedent): free-text sub-fields wrapped the same way
 * `alternativesConsidered` above is.
 */
export const decisionOptionSchema = z.object({
  key: z.string().min(1),
  label: artifactFreeText(z.string().min(1)),
  pros: z.array(artifactFreeText(z.string())).optional().default([]),
  cons: z.array(artifactFreeText(z.string())).optional().default([]),
  recommended: z.boolean().optional(),
});

// Technical Decision Schemas
export const decisionSchemas = {
  record: z.object({
    decisionType: z.enum(['architecture', 'library', 'framework', 'pattern', 'api_design', 'database', 'deployment', 'security', 'performance', 'ui_ux', 'testing', 'tooling', 'process', 'naming_convention', 'code_style']),
    // BOUNDARY HYGIENE: decisions are the same memory surface — wrap the
    // free-text prose fields so a degraded client can't poison them either (code-span aware).
    title: artifactFreeText(z.string().min(1).max(cap('technical_decisions.title'))),
    // DRIFT-FIX: description was .max(5000) and rationale .max(2000) —
    // both TEXT columns. The rationale is the "why" behind a decision; it is the last
    // prose we should be truncating. Both now carry the anti-abuse ceiling only. Safe
    // because the embed text these feed is bounded at the call site (handlers/decisions.ts).
    description: artifactFreeText(z.string().min(1).max(cap('technical_decisions.description'))),
    rationale: artifactFreeText(z.string().max(cap('technical_decisions.rationale'))),
    impactLevel: z.enum(['low', 'medium', 'high', 'critical']),
    // BOUNDARY HYGIENE (the sibling sweep): these four are PERSISTED prose an
    // agent writes, and they were the only decision free-text fields left unscanned while
    // every field around them was wrapped. Same code-span-aware predicate — quoted docs pass.
    alternativesConsidered: z.array(z.object({
      name: artifactFreeText(z.string()),
      pros: z.array(artifactFreeText(z.string())).optional(),
      cons: z.array(artifactFreeText(z.string())).optional(),
      reasonRejected: artifactFreeText(z.string())
    })).optional(),
    problemStatement: artifactFreeText(z.string().max(cap('technical_decisions.problem_statement'))).optional(),
    // Learning-loop fields settable UP FRONT (capture). success_criteria is the
    // moat field: record what "success" looks like now, evaluate it later via
    // decision_update.outcomeStatus. implementationStatus tracks the build lifecycle.
    // BOUNDARY HYGIENE: free-text learning-loop prose → artifactFreeText.
    successCriteria: artifactFreeText(z.string().max(cap('technical_decisions.success_criteria'))).optional(),
    implementationStatus: implementationStatusEnum.optional(),
    // A1: outcome fields are also settable AT RECORD TIME (mirroring implementationStatus,
    // which already round-trips on create). Previously zod's .parse() silently stripped
    // these on create → a decision recorded with a known outcome lost it. outcomeStatus
    // defaults to 'unknown' in the DB when unset; 'too_early' etc. are allowed.
    outcomeStatus: outcomeStatusEnum.optional(),
    outcomeNotes: artifactFreeText(z.string().max(cap('technical_decisions.outcome_notes'))).optional(),
    lessonsLearned: artifactFreeText(z.string().max(cap('technical_decisions.lessons_learned'))).optional(),
    // BOUNDARY HYGIENE: write-only persisted strings — scanned. (Unlike
    // `tags`, this schema is not shared with a read/search param, so wrapping it changes no
    // read behaviour.)
    affectedComponents: z.array(artifactFreeText(z.string())).optional(),
    tags: baseTagsWrite.optional(),
    // FIRST-CLASS LINKS (T5a): mint typed edges from this decision to other records, by
    // EXPLICIT spec or shorthand. Same robustness contract as context_store — a bad link
    // warns (never breaks the record); the decision + good links still persist.
    links: linksParam,
    projectId: z.string().optional(),
    metadata: baseMetadata.optional(),
    // THE DECISION INBOX: omitted -> stored as 'decided',
    // byte-identical to today. 'open' REQUIRES a non-empty question + >=2 well-formed options
    // (typed refusal, handlers/decisions.ts validateOpenDecisionShape) — nothing written on
    // failure. See gateway.decision.record's humanDescriptions for the full rule.
    answerStatus: answerStatusEnum.optional(),
    question: artifactFreeText(z.string().max(cap('technical_decisions.question'))).optional(),
    options: z.array(decisionOptionSchema).optional(),
    deadline: z.string().datetime({ offset: true }).nullable().optional(),
  }),

  search: z.object({
    query: z.string().min(1).max(transientCap('searchQuery')).optional(), // Make query optional for flexible filtering
    limit: baseLimit,
    // Add all parameters the handler actually supports (all optional)
    decisionType: z.enum(['architecture', 'library', 'framework', 'pattern',
      'api_design', 'database', 'deployment', 'security', 'performance',
      'ui_ux', 'testing', 'tooling', 'process', 'naming_convention', 'code_style']).optional(),
    status: z.enum(DECISION_STATUSES).optional(),
    // outcomeStatus is a SEPARATE column from `status` (the lifecycle): it filters the
    // learning-loop result column (technical_decisions.outcome_status). This is the
    // moat-critical READ filter for the GAP1 Evaluator — "show me the decisions that
    // FAILED / SUCCEEDED" — which `status` (active/deprecated/…) cannot express. Enum
    // matches the DB CHECK constraint exactly (outcomeStatusEnum, reused).
    outcomeStatus: outcomeStatusEnum.optional(),
    // implementationStatus is a THIRD, separate column (technical_decisions.
    // implementation_status): "has the thing we decided actually been BUILT?" — as opposed to
    // `status` (lifecycle) and `outcomeStatus` (how it turned out). It was already RETURNED in
    // every search result but was not QUERYABLE, so the half-executed-decision class could be
    // seen only one record at a time by someone who had already found the records some other
    // way. That blind spot let an earlier decision read `planned` for 12 days after the work
    // shipped and then had an audit DERIVE "unstarted" from it. an earlier Task.
    // Enum DERIVED from config/decisionVocab.ts — the SAME implementationStatusEnum
    // decision_update and decision_record use, never a second copy of the list.
    implementationStatus: implementationStatusEnum.optional(),
    // THE DECISION INBOX filter: answerStatus:'open' is the
    // inbox read — "every decision waiting on a human." A FOURTH status column, distinct
    // from status/outcomeStatus/implementationStatus above.
    answerStatus: answerStatusEnum.optional(),
    impactLevel: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    component: z.string().optional(),
    tags: baseTagsFilter.optional(),
    // REAL PAGINATION. `limit` is capped at 100, and decision_search had NO
    // offset — so a filter class with more than 100 members could not be enumerated through
    // the public tool at all, and the OUTPUT schema advertised `offset`/`hasMore` it never
    // returned. Bridge-safe via coercedInt (an MCP client serializes args as JSON and can
    // send "100"). This used to note that it mirrored project_list "rather than task_list's
    // bare z.number()" — i.e. the defect was seen, routed around locally, and left in place
    // to be copied again. There is no longer a bare one to route around:
    // coercedInt()/coercedFloat() is the standing rule for every numeric param, enforced by
    // numericParamCoercion.contract.test.ts.
    offset: coercedInt(z.number().int().min(0).optional()),
    // SORT DIRECTION over decision_date. The point of the implementationStatus
    // filter is the STALENESS list — "which decisions have been 'planned' the longest" — which
    // is inherently oldest-first, and the only order this tool could ever produce was
    // newest-first. On a semantic query this is the TIEBREAKER after relevance; relevance still
    // ranks first. Default 'newest' keeps every existing caller byte-identical.
    sortDirection: z.enum(['newest', 'oldest']).optional(),
    projectId: z.string().optional(),
    // includeOutcome arrives as a STRING over the bridge ("true"/"false"); coerce it
    // so a tool-only client isn't rejected with "Expected boolean, received string".
    includeOutcome: coercedBoolean().optional(),
    // SOFT-DELETE: exclude archived decisions by default; includeArchived
    // reveals them. coercedBoolean() for the same string-from-bridge reason as above.
    includeArchived: coercedBoolean().optional()
    // Note: dateFrom/dateTo excluded - complex date parsing not needed for AI ease-of-use
  }),

  // decision_get: fetch a SINGLE decision by id with FULL detail (all fields incl.
  // the learning-loop outcome fields). Mirrors context_search's `id` direct-lookup
  // idiom (bypasses semantic search). Accepts a full UUID OR an 8+-hex short id
  // — the short id is resolved → full UUID in the handler.
  get: z.object({
    decisionId: uuidOrShortId(),
    projectId: z.string().optional()
  }),
  
  // DEFECT A FIX (decision_update was a no-op through the bridge): the zod schema
  // declared `outcome`/`lessons` but the route handler reads outcomeStatus/
  // outcomeNotes/lessonsLearned. zod uses .parse() (not .strict()), so the real
  // params were SILENTLY STRIPPED → the handler got all-undefined → updateDecision
  // threw "No update fields provided". This schema now declares EXACTLY the params
  // the handler reads (declared==handler boundary, a past incident class fix), with the
  // learning-loop enums validated against the DB CHECK constraints.
  update: z.object({
    // Accepts a full UUID OR an 8+-hex short id; resolved in the handler.
    decisionId: uuidOrShortId(),
    status: z.enum(DECISION_STATUSES).optional(),
    // Learning-loop fields settable AFTER THE FACT (evaluate → correct).
    // Every cap here derives from its TEXT column — and derives from the
    // SAME registry entries decision_record uses, so the capture path and the evaluate path
    // can no longer disagree about how much a field may hold.
    // BOUNDARY HYGIENE: the evaluate/curate path mirrors decision_record —
    // wrap the same free-text prose fields so a leak can't enter via update either.
    outcomeStatus: outcomeStatusEnum.optional(),
    outcomeNotes: artifactFreeText(z.string().max(cap('technical_decisions.outcome_notes'))).optional(),
    lessonsLearned: artifactFreeText(z.string().max(cap('technical_decisions.lessons_learned'))).optional(),
    implementationStatus: implementationStatusEnum.optional(),
    successCriteria: artifactFreeText(z.string().max(cap('technical_decisions.success_criteria'))).optional(),
    problemStatement: artifactFreeText(z.string().max(cap('technical_decisions.problem_statement'))).optional(),
    // CONTRACT SYMMETRY (follow-up to an earlier change): supersededBy was the LAST
    // decision id arg still demanding a full `.uuid()` — it rejected the id8 short form
    // every other id-accepting arg (decisionId here, task deps, link endpoints) accepts.
    // Now uuidOrShortId(); the handler resolves an id8 → full UUID (resolveEntityId,
    // project-scoped) BEFORE the DB write, so the uuid column never sees a short id.
    supersededBy: uuidOrShortId().optional(),
    supersededReason: artifactFreeText(z.string().max(cap('technical_decisions.superseded_reason'))).optional(),
    // CURATE (T1 item 5): edit title / description / tags after the fact (previously
    // decision_update could touch only the learning-loop + supersession fields, never the
    // core prose or tags). title/description match decision_record's bounds; tags
    // re-tag/re-thread the decision. metadata is MERGED shallow (T1 item 6) — explicit
    // null deletes a key. (decision_record already accepts metadata; this makes it
    // editable.) title/description changes re-embed downstream (handler) so search stays
    // in sync.
    title: artifactFreeText(z.string().min(1).max(cap('technical_decisions.title'))).optional(),
    description: artifactFreeText(z.string().min(1).max(cap('technical_decisions.description'))).optional(),
    tags: baseTagsWrite.optional(),
    metadata: baseMetadata.optional(),
    // THE DECISION INBOX: answerStatus='open' is validated
    // against the MERGED row (this call's question/options, else the existing row's) in
    // handlers/decisions.ts — a typed refusal naming the field, nothing written.
    answerStatus: answerStatusEnum.optional(),
    question: artifactFreeText(z.string().max(cap('technical_decisions.question'))).optional(),
    options: z.array(decisionOptionSchema).optional(),
    deadline: z.string().datetime({ offset: true }).nullable().optional(),
    // projectId scopes the SHORT-ID resolution of decisionId to one project.
    // Optional + not an updatable field, so it's excluded from the .refine
    // "at least one field to update" check below. Declared so strict mode accepts it.
    projectId: z.string().optional()
  }).refine(
    data => data.status !== undefined || data.outcomeStatus !== undefined ||
            data.outcomeNotes !== undefined || data.lessonsLearned !== undefined ||
            data.implementationStatus !== undefined || data.successCriteria !== undefined ||
            data.problemStatement !== undefined || data.supersededBy !== undefined ||
            data.supersededReason !== undefined || data.title !== undefined ||
            data.description !== undefined || data.tags !== undefined ||
            data.metadata !== undefined || data.answerStatus !== undefined ||
            data.question !== undefined || data.options !== undefined ||
            data.deadline !== undefined,
    { message: 'At least one field to update must be provided (status, outcomeStatus, outcomeNotes, lessonsLearned, implementationStatus, successCriteria, problemStatement, supersededBy, supersededReason, title, description, tags, metadata, answerStatus, question, options, deadline)' }
  ),

  // STRICT-MODE SAFETY: decisions.routes.handleStats reads args.projectId via
  // resolveProjectId to scope the stats — a real accepted-and-used param. Declare it so
  // strict mode doesn't reject a legitimate project-scoped call.
  stats: z.object({
    projectId: z.string().optional(),
    // SOFT-DELETE: archived decisions are EXCLUDED from every stats
    // breakdown by default, so the counts reconcile with decision_search. This is the
    // SAME param name and the SAME meaning as decisionSchemas.search's includeArchived —
    // deliberately not a second spelling for one concept.
    includeArchived: coercedBoolean().optional()
  }),

  // SOFT-DELETE / ARCHIVE: reversible cleanup. delete → archived_at=now();
  // restore → archived_at=NULL. Accepts full UUID or 8+-hex short id (resolved in handler).
  delete: z.object({
    decisionId: uuidOrShortId(),
    projectId: z.string().optional()
  }),
  restore: z.object({
    decisionId: uuidOrShortId(),
    projectId: z.string().optional()
  }),

  // THE DECISION INBOX.
  // decision_answer: pick an option on an open/discussing decision. `option` names an
  // `options[].key` on the row itself — validated in handlers/decisions.ts (a typed refusal
  // if unknown), not here (zod cannot see the row's own options).
  answer: z.object({
    decisionId: uuidOrShortId(),
    option: z.string().min(1),
    note: artifactFreeText(z.string().max(cap('technical_decisions.answer_note'))).optional(),
    projectId: z.string().optional()
  }),
  // decision_discuss: the escape hatch — kick an open decision back for more context.
  discuss: z.object({
    decisionId: uuidOrShortId(),
    note: artifactFreeText(z.string().max(cap('technical_decisions.answer_note'))).optional(),
    projectId: z.string().optional()
  })
};
