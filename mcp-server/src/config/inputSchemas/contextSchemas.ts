import { z } from 'zod';
import { AUTO_THREAD_OPT_OUT_FLAG } from '../autoThreadConfig.js';
import { contextTypeEnum } from '../contextTypes.js';
import { cap, transientCap } from '../fieldLimits.js';
import { altitudeEnum, artifactFreeText, baseLimit, baseMetadata, baseRelevanceScore, baseTagsFilter, baseTagsWrite, coercedBoolean, coercedFloat, coercedInt, linksParam, recallResponseFormat, uuidOrShortId } from './primitives.js';

// Context Management Schemas
export const contextSchemas = {
  store: z.object({
    // Store the user's FULL content — never silently lose data (the operator's no-data-loss
    // bar). The old .max(10000) cap rejected real conversational turns (~23k chars)
    // with a 500 and was the LongMemEval eval pain. There is no hard *storage* limit:
    // `contexts.content` is Postgres TEXT, and the embedding path is independently
    // bounded — the handler embeds only request.content.substring(0, 1000) (see
    // handlers/context.ts), so the local model's token limit (EMBEDDING_MAX_TEXT_LENGTH,
    // default 8000) is never reached regardless of stored length. The stored row keeps
    // everything and stays retrievable. The generous 5MB ceiling below is ONLY an
    // anti-abuse guard (well above any real turn and below express.json's 10mb body
    // limit) so a pathological payload can't OOM the process — it is not a content cap.
    // BOUNDARY HYGIENE: + artifactFreeText — contexts are the same memory
    // surface as tasks and can be poisoned the same way by a degraded client. Code-span
    // aware, so a context legitimately documenting tool-call XML inside backticks/fences
    // (common for us) still stores fine; only a RAW un-quoted leak is rejected.
    content: artifactFreeText(z.string().min(1).max(cap('contexts.content'))),
    // One source for the domain: CONTEXT_TYPES in @mandrel/contracts (via
    // config/contextTypes.ts). The DB CHECK constraint is the only other copy.
    type: contextTypeEnum(),
    tags: baseTagsWrite,
    relevanceScore: baseRelevanceScore,
    metadata: baseMetadata,
    // FIRST-CLASS LINKS (T5a): mint typed edges from this context to other records, by
    // EXPLICIT spec or shorthand. Robust: a bad/unresolvable link warns (never breaks the
    // store); the record + good links still persist.
    links: linksParam,
    // AUTO-THREAD OPT-OUT (T5b): when true, SKIP the automatic
    // active-thread edges for this single write (the writer is being deliberate). The
    // param NAME is sourced from config (AUTO_THREAD_OPT_OUT_FLAG) so the schema, the
    // route check, and the docs can never drift. coercedBoolean() so "true"/"false" over
    // the HTTP bridge are handled. [autoThreadOptOut] is a computed key from that config.
    [AUTO_THREAD_OPT_OUT_FLAG]: coercedBoolean().optional(),
    // CARRIED FIELDS (P5.4) — MODE and SPINE as SCHEMA rather than prose a regex scrapes.
    // Both are plain OPTIONAL STRINGS on purpose, and `mode` is deliberately NOT a
    // z.enum(): the recognised vocabulary is a SUGGESTION (config/handoffCarriedFieldsConfig.ts),
    // and a zod enum would REJECT an unrecognised value at the boundary — turning "your
    // mode is unusual" into "your handoff was not stored". Losing a handoff is
    // catastrophic; storing an odd mode is not. Recognition happens in the service, which
    // warns and stores. The only bound here is the anti-abuse length cap every free string
    // on this surface carries.
    // BOUNDARY HYGIENE: free-text carried values, scanned like every other
    // stored string. This does NOT reintroduce the enum problem the comment above rejects —
    // an UNRECOGNISED mode still stores fine; only a raw structural leak is refused, and a
    // handoff whose MODE line is leaked XML has already lost the thing it was carrying.
    mode: artifactFreeText(z.string().max(transientCap('handoffMode'))).optional(),
    spine: artifactFreeText(z.string().max(transientCap('handoffSpine'))).optional(),
    projectId: z.string().optional(),
    sessionId: z.string().optional()
  }),
  
  search: z.object({
    // SHORT-ID SYMMETRY (T1 item 2): context_search.id used to be strict `.uuid()` while
    // every mutate/detail tool already accepts an 8+-hex short id via uuidOrShortId().
    // That asymmetry meant a tool-only agent who copied a short id from a list couldn't
    // do a direct context_search by it. Now it accepts a full UUID OR an id8, resolved
    // (project-scoped, parameterized, wildcard-rejecting) in the handler exactly like the
    // other tools. Direct lookup by context id — bypasses semantic search.
    id: uuidOrShortId().optional(),
    query: z.string().min(1).max(transientCap('searchQuery')).optional(), // Optional when id is provided
    type: contextTypeEnum().optional(),
    tags: baseTagsFilter,
    limit: baseLimit,
    minSimilarity: coercedFloat(z.number().min(0).max(100).optional()),
    offset: coercedInt(z.number().int().min(0).optional()),
    projectId: z.string().optional(),
    sessionId: z.string().optional(),
    // ADDITIVE structured created_at range (an earlier task — search consolidation). ISO
    // timestamps; forwarded to the one engine as `created_at >= dateFrom` / `<= dateTo`.
    // Optional → no behavior change for existing callers.
    dateFrom: z.string().optional(),
    dateTo: z.string().optional(),
    // RECALL payload control (T1 item 1): 'concise' (default) truncates each content to
    // RECALL_CONCISE_MAXLEN with a "fetch full" affordance; 'detailed' returns full
    // content. Fixes the heaviest path dumping full bodies ×N. Default applied in-route.
    response_format: recallResponseFormat.optional(),
    // THE ADVERTISED SIZE DIAL (SEARCH P3): headline | summary | full, the
    // same three values with the same meaning on every read tool. Default applied in-route
    // from RECALL_DEFAULT_ALTITUDE (still `full` — see recallConfig for why that default
    // must not become `summary`).
    altitude: altitudeEnum.optional(),
    // SOFT-DELETE: by DEFAULT exclude archived contexts (archived_at IS
    // NULL). Pass includeArchived:true to also return archived rows. coercedBoolean() so
    // the bridge's "true"/"false" string is accepted (never the truthiness footgun).
    includeArchived: coercedBoolean().optional()
  }).refine(data => data.id || data.query || (data.tags !== undefined && data.tags.length > 0), {
    // Accept a TAGS-ONLY call (id OR query OR a non-empty tags array). A tags-only
    // request is answered by the existing `tags && $1` GIN filter (no dummy query
    // needed). Behavior when a query is present is unchanged.
    message: "Provide at least one of: 'id', 'query', or a non-empty 'tags' array"
  }),
  
  get_recent: z.object({
    limit: coercedInt(z.number().int().min(1).max(20).default(5)),
    projectId: z.string().optional(),
    // RECALL payload control (T1 item 1): 'concise' (default) truncates each content;
    // 'detailed' returns full content. Same policy + config as context_search.
    response_format: recallResponseFormat.optional(),
    // THE ADVERTISED SIZE DIAL (SEARCH P3) — same enum, same semantics.
    altitude: altitudeEnum.optional(),
    // SOFT-DELETE: exclude archived by default; includeArchived:true reveals them.
    includeArchived: coercedBoolean().optional()
  }),

  // CURATE (T1 item 4 — redesign §4 Capability 4): context_update. Contexts were
  // IMMUTABLE after write (only soft-delete/restore existed), so a typo'd thread tag or a
  // stale back-link couldn't be repaired — the linking grammar wasn't curate-able. This
  // edits a stored context: content, tags (re-tag/re-thread), metadata (MERGE, not
  // replace — T1 item 6), relevanceScore. Accepts a full UUID or 8+-hex short id
  // (resolved project-scoped in the handler). Strict: only declared keys. At least one
  // editable field required (contextId/projectId are not edits).
  update: z.object({
    contextId: uuidOrShortId(),
    // same ceiling as store (anti-abuse, not a content cap) + artifactFreeText
    // so the edit path can't smuggle in the leak the store path now rejects.
    content: artifactFreeText(z.string().min(1).max(cap('contexts.content'))).optional(),
    tags: baseTagsWrite, // re-tag / re-thread (validated+normalized by the handler like store)
    // metadata is MERGED shallow over the existing object (T1 item 6); an explicit null
    // value DELETES that key. baseMetadata is z.record(z.string(), z.any()), so null values are
    // accepted here and interpreted as deletes by mergeMetadata.
    metadata: baseMetadata,
    relevanceScore: baseRelevanceScore,
    projectId: z.string().optional()
  }).refine(
    data => data.content !== undefined || data.tags !== undefined ||
            data.metadata !== undefined || data.relevanceScore !== undefined,
    { message: 'At least one field to update must be provided (content, tags, metadata, relevanceScore)' }
  ),

  // ARTIFACT REFERENCE RESOLUTION. Reads the structured
  // artifact references stored on a record's metadata and returns, per reference: the SOURCE,
  // the EXPECTED IDENTITY (hash/head/base) and RETRIEVAL INSTRUCTIONS — the deterministic
  // lookup that replaces reading a handoff's prose. Supplying observed* asks for an ACCEPTANCE
  // ADJUDICATION, which is fail-closed: a mismatch is a loud error, never a warning.
  artifact: z.object({
    id: uuidOrShortId(),
    recordType: z.enum(['context', 'task', 'decision']).optional(),
    // Which reference to adjudicate when observed* are supplied (default 0). Resolution
    // always covers EVERY reference on the record regardless.
    index: coercedInt(z.number().int().min(0).optional()),
    // What the caller MEASURED after fetching the artifact. Hex shapes are checked here so a
    // garbage "observation" can never be silently compared and silently pass.
    // NOTE (Reviewer N-B, the optional half): tightening these to the config's exact hex
    // lengths would change the DERIVED tools/list inputSchema — i.e. the golden fixture, which
    // is the reviewer's to regenerate from the merged source. The nit was explicitly "fix it if
    // it's free"; a wire-surface change is not free, so it is deliberately NOT made here. The
    // safe degrade is unchanged and now reports honestly: a too-short revision comes back as
    // `inconclusive` ("supplied but too abbreviated to confirm"), never as acceptance and never
    // as the caller's silence. See compareIdentity in config/artifactRef.ts.
    observedSha256: z.string().regex(/^[0-9a-fA-F]+$/, 'observedSha256 must be hex').optional(),
    observedHead: z.string().regex(/^[0-9a-fA-F]+$/, 'observedHead must be hex').optional(),
    projectId: z.string().optional()
  }),

  // STRICT-MODE SAFETY: the handler (context.routes.handleStats) reads
  // args.projectId via resolveProjectId to scope the stats, so projectId is a REAL,
  // accepted-and-used param. It was missing from the zod schema, so under strict mode a
  // legitimate project-scoped call would have been wrongly rejected. Declare it (don't
  // drop it) — declared == accepted == handler-reads.
  stats: z.object({
    projectId: z.string().optional(),
    // SOFT-DELETE: archived contexts are EXCLUDED from every count by
    // default so the numbers reconcile with context_search. SAME param name and meaning as
    // contextSchemas.search's includeArchived — one concept, one spelling.
    includeArchived: coercedBoolean().optional()
  }),

  // SOFT-DELETE / ARCHIVE: reversible cleanup through the public tool
  // surface (no raw SQL). `delete` sets archived_at=now(); `restore` clears it. Both
  // accept a full UUID OR an 8+-hex short id (resolved project-scoped in the handler).
  delete: z.object({
    contextId: uuidOrShortId(),
    projectId: z.string().optional()
  }),
  restore: z.object({
    contextId: uuidOrShortId(),
    projectId: z.string().optional()
  })
};
