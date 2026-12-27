import { z } from 'zod';
import { THREAD_ALTITUDES, THREAD_CONFIG } from '../threadConfig.js';
import { TRUST_BANDS } from '../trustConfig.js';
import { SMART_SEARCH_SOURCE_KEYS } from '../searchMergeConfig.js';
import { transientCap } from '../fieldLimits.js';
import { altitudeEnum, artifactFreeText, baseLimit, baseMetadata, baseQuery, coercedBoolean, coercedFloat, coercedInt, edgeNodeTypeEnum, edgeTypeEnum, uuidOrShortId } from './primitives.js';

// Smart Search & AI Recommendations Schemas
export const smartSearchSchemas = {
  search: z.object({
    query: baseQuery,
    projectId: z.string().optional(),
    // includeTypes is the REAL source filter the handler honors.
    //
    // CONSTRAINED TO THE SOURCE VOCABULARY. This was `z.array(z.string())`,
    // and an unconstrained string array is not a lax validator — it is a MEASURING
    // INSTRUMENT WITH ONLY TWO STATES WHERE THREE EXIST (C1). An unknown key passed
    // validation, matched no adapter in sourceAdapters(), contributed no candidates, and
    // came back as `results: []` with `ok: true` — so "your query found nothing" and "the
    // source you named does not exist" were the SAME ANSWER. Measured consequence:
    // `includeTypes:['task']` returned a clean empty success for the entire period the task
    // vectors were baked but unread, which is indistinguishable from a project with no
    // matching tasks. It now fails with zod naming the valid set.
    //
    // The enum DERIVES from SMART_SEARCH_SOURCE_KEYS, so the accepted set, the advertised
    // inputSchema (buildInputSchema reads this very zod schema) and the adapter list cannot
    // drift. Note it is the VOCABULARY, not SMART_SEARCH_DEFAULT_SOURCES: a source that is
    // built but not yet in the default set must still be explicitly requestable, which is
    // what makes the default-set flip independently revertable.
    includeTypes: z.array(z.enum(SMART_SEARCH_SOURCE_KEYS as unknown as [string, ...string[]])).optional(),
    // DRIFT-FIX: `scope` was DEPRECATED (removed). It was advertised but
    // NEVER forwarded/read by handleSmartSearch / smartSearchHandler.smartSearch — a
    // redundant, singular-form duplicate of includeTypes that additionally named sources
    // that no longer exist (naming registry dropped in migration 034; agent system removed
    // in migration 016). Removing it makes advertised == accepted == actually-works rather
    // than advertising a no-op that names phantom sources. Use includeTypes instead.
    limit: baseLimit,
    // THE SIZE DIAL IT NEVER HAD (SEARCH P3). smart_search returned the WHOLE
    // body of every row — 15,498 o200k tokens at limit 10 on prod, 14,379 of them in
    // structuredContent alone. Default `summary` (SMART_SEARCH_DEFAULT_ALTITUDE).
    altitude: altitudeEnum.optional()
  }),

  recommendations: z.object({
    context: z.string().max(transientCap('recommendationContext')),
    projectId: z.string().optional(),
    type: z.enum(['naming', 'implementation', 'architecture', 'testing']).optional()
  })
};

// TYPED-EDGE GRAPH Schemas (Mandrel Core Redesign T2a).
// The edge_type / node_type enums DERIVE from the single-source domain
// (config/edgeTypes.ts) so the zod validation, the model-facing inputSchema, and the
// DB CHECK can never drift. Ids accept a full UUID OR an 8+-hex short id (uuidOrShortId,
// resolved project-scoped in the handler) exactly like every other id-taking tool.
// edgeTypeEnum / edgeNodeTypeEnum are defined ONCE at the top (hoisted so the T5a
// `links` write param shares them). Reused here for the explicit link/unlink/get_links.
export const linkSchemas = {
  // link: create a typed edge from → to for edges that can't be inferred, and to REPAIR.
  link: z.object({
    from: uuidOrShortId(),
    fromType: edgeNodeTypeEnum,
    to: uuidOrShortId(),
    toType: edgeNodeTypeEnum,
    edgeType: edgeTypeEnum,
    metadata: baseMetadata,
    projectId: z.string().optional()
  }),
  // unlink: remove a typed edge (the curate/repair counterpart).
  unlink: z.object({
    from: uuidOrShortId(),
    to: uuidOrShortId(),
    edgeType: edgeTypeEnum,
    projectId: z.string().optional()
  }),
  // get_links: read a record's edges in both directions (T2b trust / T3 recall_thread).
  get_links: z.object({
    id: uuidOrShortId(),
    // optional direction filter; defaults to 'both' in the handler.
    direction: z.enum(['out', 'in', 'both']).optional(),
    // optional edge-type filter (restrict the walk); validated against the domain.
    edgeTypes: z.array(edgeTypeEnum).optional(),
    projectId: z.string().optional()
  })
};

// recall_thread Schema (Mandrel Core Redesign T3) — THE headline pull tool.
// The altitude enum + edge-type enum + trust-band floor all DERIVE from the single-source
// config modules (threadConfig / edgeTypes / trustConfig) so the schema, the inputSchema,
// and the engine can never drift. Lenient inputs, strict declared output (the §7 discipline).
export const threadAltitudeEnum = z.enum(THREAD_ALTITUDES as unknown as [string, ...string[]]);
export const trustBandEnum = z.enum(TRUST_BANDS as unknown as [string, ...string[]]);
export const recallThreadSchemas = {
  recall_thread: z.object({
    // anchor: a ref:<slug>, OR a full UUID / 8+-hex short id of a context/decision/task.
    // NOT uuidOrShortId() — a ref:<slug> is a legal anchor too, so accept any non-empty
    // string here and resolve (robustly, actionable error) in the engine.
    anchor: z.string().min(1).max(transientCap('threadAnchor')),
    // altitude: TWO axes, one enum, both derived from THREAD_ALTITUDES:
    //   content/zoom  — headline | summary | full (content depth per node; default summary),
    //   projection    — current (the deterministic current-state read model).
    altitude: threadAltitudeEnum.optional(),
    // optional edge-type filter restricting the walk (subset of the v1 domain).
    edgeTypes: z.array(edgeTypeEnum).optional(),
    // optional BFS depth; clamped to [1, maxDepth] in the engine. coercedInt for the bridge.
    depth: coercedInt(z.number().int().min(1).max(THREAD_CONFIG.maxDepth)).optional(),
    // optional TOTAL-NODE cap; clamped to [1, maxNodesCeiling] in the engine, which reports
    // the applied value as `maxNodesUsed`. THE resumability lever for a truncated thread:
    // re-call with `nodes.length + truncatedCount`. The bound derives from THREAD_CONFIG so
    // the schema and the engine's clamp cannot drift (they are the same number).
    maxNodes: coercedInt(z.number().int().min(1).max(THREAD_CONFIG.maxNodesCeiling)).optional(),
    // optional trust floor: a BAND name (trusted/ok/unproven/stale/superseded/contradicted)
    // OR a numeric score in [0,1]. Nodes below the floor are dropped (the anchor never is).
    // coercedFloat wraps the WHOLE union: a decimal string ("0.5") becomes 0.5 for the
    // numeric arm, while a band name ("trusted") is not a numeric string and passes through
    // untouched to the enum arm. This shape is why the wrap must live HERE and not be left to
    // the central coerceArgsToDeclaredTypes seam, which treats ZodUnion as deny-by-default —
    // measured on prod v0.17.0: minTrust:0.5 succeeded, minTrust:"0.5" was rejected.
    minTrust: coercedFloat(z.union([trustBandEnum, z.number().min(0).max(1)]).optional()),
    projectId: z.string().optional()
  })
};

// Session active-thread anchor Schemas (Mandrel Core Redesign T5b) — THE
// deterministic auto-threading layer's control surface. Ids accept a full UUID OR an
// 8+-hex short id (uuidOrShortId, resolved project-scoped in the handler) exactly like
// every other id-taking tool. thread_set requires at least one of task/decision (the
// route enforces "at least one" with an actionable error — zod can't express "≥1 of an
// optional set" without an awkward refine that would muddy the actionable message).
export const threadSchemas = {
  // thread_set (DEPRECATED alias → branch_open): accepts the legacy task/decision params.
  // `replace` is accepted-but-inert (a position IS a whole replacement) so old callers
  // don't break on strict-key validation.
  thread_set: z.object({
    task: uuidOrShortId().optional(),
    decision: uuidOrShortId().optional(),
    replace: coercedBoolean().optional(),
    projectId: z.string().optional()
  }),
  // thread_current (DEPRECATED alias → branch_current). No params (per-session state).
  thread_current: z.object({}),
  // thread_clear (DEPRECATED alias → branch_close). No params (per-session state).
  thread_clear: z.object({})
};

// Branch position Schemas (PHASE 1 positional membership)
// — the session's CURRENT BRANCH control surface. branch_open takes the spine id
// (full UUID or 8+-hex short id — resolved project-scoped across context/decision/task,
// never first-match); branch_current / branch_close operate on per-session state and take
// only the optional projectId scope.
export const branchSchemas = {
  // id and/or name: id alone opens (unchanged); name alone opens the branch
  // holding that name or alias; both NAME (or rename) the spine and open it. The name RULE is
  // not checked here — config/branchNameConfig.ts + services/branchNames.ts own it, so the
  // refusal text lists the prefixes in one place.
  branch_open: z.object({
    id: uuidOrShortId().optional(),
    name: z.string().min(1).optional(),
    // purpose (D1b): with an UNKNOWN `name` and no `id`, starts the branch as a
    // charter CONTEXT spine (services/branchCharter.ts). Ignored for nothing — with an id or
    // an existing name it writes nothing and returns an offer.
    purpose: z.string().min(1).optional(),
    projectId: z.string().optional()
  }).refine((d) => d.id !== undefined || d.name !== undefined, {
    message: 'branch_open requires `id` (the record to stand on), `name` (a branch name), or both (to name a branch)',
  }),
  branch_current: z.object({
    projectId: z.string().optional()
  }),
  branch_close: z.object({
    projectId: z.string().optional()
  }),
  // branch_history (SK2) — read a branch's members, open or CLOSED. Takes the
  // spine id through the same uuidOrShortId contract branch_open uses (resolved project-
  // scoped across context/decision/task, never first-match) plus the two scope/paging knobs.
  // STRICT: exactly these three. The walk DEPTH is deliberately not a param — it is a server
  // bound in config/branchHistoryConfig.ts, reported back when it bites, not a caller knob.
  branch_history: z.object({
    id: uuidOrShortId(),
    projectId: z.string().optional(),
    // coercedInt: a JSON-serializing MCP client sends "20", not 20 (numericParamCoercion
    // guards the whole surface on this). The CEILING is not declared here — it is
    // BRANCH_HISTORY_CONFIG.maxLimit, applied at the route, which clamps and says so rather
    // than rejecting; a max() here would turn a tunable server bound into a wire contract.
    limit: coercedInt(z.number().int().positive().optional())
  }),
  // branch_assign / branch_unassign (P3) — DECLARE or REMOVE a record's
  // branch after the fact. Both ids go through the SAME uuidOrShortId contract every other
  // id-taking tool uses (resolved project-scoped across context/decision/task, never
  // first-match). `spine` is required on assign because a nullable spine encoding "remove"
  // was REJECTED: it makes a required identifier nullable to smuggle in a second verb.
  // `reason` is free text for the audit row; its LENGTH bound is a server tunable
  // (MEMBERSHIP_MOVE_CONFIG.maxReasonLength) applied at the service, which truncates and
  // keeps the row rather than rejecting a call over a long sentence.
  branch_assign: z.object({
    id: uuidOrShortId(),
    spine: uuidOrShortId(),
    // BOUNDARY HYGIENE (finishing the sweep): the reason is PERSISTED to
    // branch_membership_moves.reason and read back as audit prose. The length rule stays at
    // the service (it truncates rather than rejects); this adds only the leaked-XML refusal.
    reason: artifactFreeText(z.string()).optional(),
    projectId: z.string().optional()
  }),
  branch_unassign: z.object({
    id: uuidOrShortId(),
    reason: artifactFreeText(z.string()).optional(),
    projectId: z.string().optional()
  })
};
