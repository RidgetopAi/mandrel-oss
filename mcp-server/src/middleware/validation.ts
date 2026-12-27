/**
 * ORACLE HARDENING: INPUT VALIDATION MIDDLEWARE
 * Zod-based validation for all AIDIS MCP tool requests
 * Prevents malformed input and ensures data integrity
 */

import { z } from 'zod';
import { ToolValidationError } from '../config/validationErrorConfig.js';
import { formatZodErrorMessage } from '../utils/actionableError.js';
import { kindOf, unionOptions, unwrapToObject, unwrapZodType } from '../utils/zodIntrospect.js';
import { INT_STRING_PATTERN, FLOAT_STRING_PATTERN } from '../config/paramCoercionConfig.js';
import { validationSchemas } from '../config/inputSchemas/registry.js';
import { coerceBooleanValue, coerceIntValue, coerceFloatValue } from '../config/inputSchemas/primitives.js';

// The coercion helpers and the schema registry live in config/inputSchemas (below the
// middleware layer, where config/toolDefinitions can read them); re-exported for existing callers.
export { validationSchemas, coerceBooleanValue, coerceIntValue, coerceFloatValue };

/**
 * STRICT MODE: the set of param names a tool's zod schema declares.
 * Unwraps the .refine()/.preprocess() wrappers (ZodEffects) to reach the underlying
 * ZodObject so refined schemas (context_search, *_update) report their real keyset.
 * One central derivation from the SAME zod schema that gates VALUES, so the advertised
 * inputSchema (additionalProperties:false), the declared keys here, and the value
 * validator can never drift apart. Returns null for a non-object schema (none today).
 */
function declaredKeys(schema: unknown): Set<string> | null {
  // Unwrap the transform/preprocess pipes down to the inner object (.refine() is a check
  // on the object itself in zod 4 — nothing to unwrap).
  const obj = unwrapToObject(schema);
  return obj ? new Set(Object.keys(obj.shape)) : null;
}

/**
 * The declared parameter names for a TOOL NAME (project-binding).
 *
 * The public, tool-keyed face of `declaredKeys` above. `services/projectBinding.ts` asks
 * the tool's OWN schema which of its parameters names a project, rather than carrying a
 * second hand-maintained list of "tools that take a projectId" — a second list is exactly
 * the drift a past incident (#5, count the copies) is about. Returns null for an unknown tool
 * or a non-object schema; the caller then treats the tool as declaring no project scope.
 */
export function declaredParamKeys(toolName: string): Set<string> | null {
  const schema = validationSchemas[toolName as keyof typeof validationSchemas];
  if (!schema) return null;
  return declaredKeys(schema);
}

/**
 * STRICT MODE (Change B): the subset of a tool's declared params that are REQUIRED
 * (not optional / not defaulted). Same ZodEffects-unwrap as declaredKeys, then keeps the shape
 * entries whose zod type is NOT optional (`isOptional()` is true for ZodOptional AND for a param
 * with a `.default()`, so defaulted params are correctly treated as non-required). Threaded into
 * the actionable `unrecognized_keys` error so it can name the params that ARE required (mirroring
 * the enum error which already lists allowed values). Returns [] for a non-object schema.
 */
function requiredKeys(schema: unknown): string[] {
  const obj = unwrapToObject(schema);
  if (!obj) return [];
  return Object.entries(obj.shape)
    .filter(([, v]: [string, any]) => (typeof v?.isOptional === 'function' ? !v.isOptional() : true))
    .map(([k]) => k);
}

/**
 * SCHEMA-DRIVEN PARAM COERCION (P0) — the whole-class fix for
 * "the gateway surface strips param types".
 *
 * WHAT IT REPLACES. This supersedes `MandrelMcpServer.deserializeParameters()`, a hardcoded
 * NAME ALLOW-LIST (arrayParams=[tags,…], numberParams=[limit,…]) that rescued a param only if
 * someone had remembered to add its NAME to a literal list, with a SILENT PASS-THROUGH default
 * for everything else — the allow-by-default disease a past incident names. `progress` was on neither
 * list and there was no object branch at all, so every `metadata` param went unrescued.
 * The severity was asymmetric and that is the real point: an unrescued NUMBER fails LOUD
 * (z.number() rejects the string) but an unrescued ARRAY fails SILENTLY — JSON-string in,
 * filter quietly dropped, WRONG RESULTS out.
 *
 * WHY THE SCHEMA IS THE RIGHT ORACLE. We already hold the tool's declared zod schema right
 * here, and this function sits on the ONE seam every op crosses on every transport (flat via
 * validationMiddleware, gateway via dispatchGateway, discover.ping/status via its delegate).
 * So the declared type — not a name — decides the conversion, and a newly-added param is
 * covered the moment it is declared. There is no list to keep in sync, which is exactly what
 * made the old mechanism rot.
 *
 * ZERO TOKEN COST. The schema is consulted SERVER-SIDE and never advertised. This does NOT
 * widen the lazy inputSchema, so the ~86% tool-surface token cut (1318 tokens lazy vs ~11,600
 * full) is untouched. Advertising fuller schemas would ALSO fix the bug and is the wrong fix
 * for that reason; MANDREL_TOOLLIST_MODE=full remains an emergency lever only.
 *
 * DENY BY DEFAULT — the governing rule. A value is converted only when the declared type is
 * unambiguous AND the string matches a narrow grammar (config/paramCoercionConfig.ts). In
 * EVERY other case the ORIGINAL string is left in place so the strict validator rejects it
 * LOUDLY. We never substitute a wrong-but-plausible value: "abc" for a number stays "abc"
 * (it does NOT become NaN or 0), malformed JSON for an array stays a string (it does NOT
 * become []), and "maybe" for a boolean stays "maybe" (it does NOT become true). A loud
 * error is always preferred to a silent wrong answer.
 *
 * DECLARED STRINGS ARE NEVER TOUCHED. A param declared ZodString/ZodEnum is returned
 * byte-identical — no trim, no re-encode, no retype. `query` depends on this (it must reach
 * the reserved-prefix guard exactly as the caller typed it), and so does every id/handle param.
 * UNIONS ARE DELIBERATELY NOT COERCED: a union's intended target type is ambiguous, and
 * guessing is precisely the failure mode this function exists to prevent.
 */
// unwrapZodType lives in utils/zodIntrospect.ts (the one place that reads zod internals).
/** Numeric coercion that preserves integer precision (parseInt) and still accepts decimals. */
function coerceNumberValue(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (INT_STRING_PATTERN.test(s)) return coerceIntValue(v);
  if (FLOAT_STRING_PATTERN.test(s)) return coerceFloatValue(v);
  return v; // garbage left for z.number() to reject LOUDLY
}

/**
 * Convert one transport-stringified value to the type its zod schema DECLARES.
 * Returns the value UNCHANGED whenever conversion is not unambiguously safe.
 */
function coerceValueToDeclaredType(declared: any, value: unknown): unknown {
  // Only transport-stringified values are candidates; a correctly-typed value is never touched.
  if (typeof value !== 'string') return value;

  const base = unwrapZodType(declared);
  const kind = kindOf(base);

  switch (kind) {
    // Declared string-ish → NEVER touched (the `query` passthrough guarantee).
    case 'string':
    case 'enum':
    case 'literal':
      return value;

    // DELIBERATELY RETAINED, though numericParamCoercion.contract.test.ts now proves every
    // numeric leaf in validationSchemas carries its own coercedInt/coercedFloat wrapper.
    // PRECISELY: this branch is REDUNDANT, not idle — and the order matters. This walker runs
    // at :1654, BEFORE schema.parse() at :1656, so for a TOP-LEVEL numeric it is this branch
    // that does the conversion and the z.preprocess wrapper that becomes the no-op, not the
    // other way round. Kept on purpose, as a BACKSTOP rather than as a second policy:
    //   - It delegates to coerceNumberValue → coerceIntValue/coerceFloatValue, the SAME single
    //     source the wrappers use. There is no second rule here that could drift; the only
    //     thing that differs between the two delivery points is COVERAGE, and coverage is now
    //     derived by that guard rather than hand-maintained.
    //   - If the guard ever regresses or a schema is built outside validationSchemas, this is
    //     what keeps a stringified number working instead of 400-ing a caller.
    // NOTE the asymmetry that makes the wrappers non-negotiable and this branch insufficient
    // on its own: this walker sees TOP-LEVEL keys only, while a z.preprocess wrapper runs
    // inside .parse() and therefore reaches union arms, array elements and shared consts.
    // recall_thread.minTrust (a union) is the existence proof — it was broken on prod v0.17.0
    // precisely because only this seam covered it and unions are deny-by-default below.
    // Do NOT delete the seam itself: it is still the ONLY rescue for bare booleans and for
    // JSON-stringified arrays/objects, which no wrapper covers.
    case 'number':
      return coerceNumberValue(value);

    case 'boolean':
      return coerceBooleanValue(value);

    case 'array':
    case 'tuple': {
      const parsed = tryJsonParse(value);
      // Only accept a value that actually IS an array; malformed JSON or a JSON scalar
      // stays a string so z.array() rejects it loudly rather than silently dropping a filter.
      return Array.isArray(parsed) ? parsed : value;
    }

    case 'object':
    case 'record': {
      const parsed = tryJsonParse(value);
      const isPlainObject =
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
      return isPlainObject ? parsed : value;
    }

    // A union that OFFERS an array shape (task_list's `stage: enum | enum[]`, the single-or-
    // array pattern the header comment at :1214 documents) gets the SAME JSON-array rescue a
    // bare ZodArray field gets above — narrowly: only triggers when an arm is actually an
    // array, so a genuinely ambiguous union (e.g. string | number, recall_thread.minTrust)
    // still falls through to DENY BY DEFAULT below. A plain scalar string (e.g. "draft") is
    // left untouched here and matches the enum arm at .parse() exactly as before.
    case 'union': {
      const hasArrayArm = unionOptions(base).some((opt) => {
        const t = kindOf(unwrapZodType(opt));
        return t === 'array' || t === 'tuple';
      });
      if (!hasArrayArm) return value;
      const parsed = tryJsonParse(value);
      return Array.isArray(parsed) ? parsed : value;
    }

    // discriminated union / any / unknown / anything unrecognized:
    // ambiguous or untyped → DENY BY DEFAULT, leave the string for the validator to judge.
    default:
      return value;
  }
}

/** JSON.parse that yields a sentinel instead of throwing; a parse error must never be swallowed silently. */
const JSON_PARSE_FAILED = Symbol('json-parse-failed');
function tryJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return JSON_PARSE_FAILED;
  }
}

/**
 * Walk a tool's declared object shape and coerce each stringified argument to its declared
 * type. Non-object schemas and undeclared keys are left entirely alone (the strict-key check
 * above is what rejects undeclared keys — coercion never has an opinion about them).
 */
export function coerceArgsToDeclaredTypes(schema: unknown, args: any): any {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;

  const shapeHolder = unwrapZodType(schema);
  if (kindOf(shapeHolder) !== 'object' || !shapeHolder.shape) return args;

  const shape = shapeHolder.shape;
  let mutated = false;
  const out: Record<string, any> = { ...args };

  for (const key of Object.keys(out)) {
    const declared = shape[key];
    if (!declared) continue; // undeclared → not ours to coerce
    const coerced = coerceValueToDeclaredType(declared, out[key]);
    if (coerced !== out[key]) {
      out[key] = coerced;
      mutated = true;
    }
  }

  return mutated ? out : args;
}

/**
 * Validate MCP tool arguments using Zod schemas
 * @param toolName Name of the MCP tool
 * @param args Arguments to validate
 * @returns Validated arguments or throws validation error
 */
export function validateToolArguments(toolName: string, args: any): any {
  const schema = validationSchemas[toolName as keyof typeof validationSchemas];

  if (!schema) {
    throw new Error(`No validation schema found for tool: ${toolName}`);
  }

  // Normalize synonyms for decision tools (AI-friendly parameter names). This runs
  // BEFORE the strict-key check so legitimate AI synonyms (reasoning→rationale, etc.)
  // are mapped to canonical names and never tripped as "unknown params".
  if (toolName === 'decision_record' || toolName === 'decision_search' || toolName === 'decision_update') {
    args = normalizeDecisionSynonyms(toolName, args);
  }

  // TOOL-SCOPED PARAM SYNONYMS (MCP-2026 rebuild Phase 3). The Phase-3
  // gateway canary showed the blind model reaching for the intuitive param name on two
  // ops (project.switch given `name`, decision.record given `type`) → strict-key-rejected.
  // Accept the intuitive name as an ADDITIVE alias, SCOPED per opId (keyed by toolName)
  // so it can never bleed onto a sibling op with a real param of that name. Runs BEFORE
  // the strict-key check so the alias is mapped, not tripped as an unknown param. Because
  // the gateway dispatcher delegates to validateToolArguments(opId, …), this one seam
  // covers BOTH the flat call and the gateway branch. See TOOL_PARAM_SYNONYMS.
  args = normalizeToolParamSynonyms(toolName, args);

  // ID-PARAM SYNONYM NORMALIZATION (MCP-2026 rebuild Phase 1).
  // The rebuild's gateway `$defs.Ref` unifies every record-handle param on the name `id`
  // (and the bulk list on `ids`). Phase 1 does NOT yet CHANGE the advertised param names —
  // that would break the byte-identical tools/list gate — so the drifted legacy names
  // (`contextId`/`decisionId`/`taskId`/`task_ids`) remain the ADVERTISED + zod-declared
  // canonical AND stay natively accepted. This shim additionally ACCEPTS the new
  // `id`/`ids` names by normalizing them onto whichever legacy name the op declares, so a
  // caller using the future canonical works today and no live caller breaks. When Phase 2
  // flips the declared canonical to `id`, this same seam maps the legacy names the other
  // direction (still no break). Runs BEFORE the strict-key check so `id`/`ids` are not
  // tripped as unknown params.
  const declared = declaredKeys(schema);
  if (declared) {
    args = normalizeIdSynonyms(args, declared);
  }

  // STRICT-MODE ENFORCEMENT: reject UNDECLARED params so the validator
  // matches the strict (additionalProperties:false) inputSchema the model is shown.
  // zod's .parse() silently STRIPS unknown keys (it doesn't reject them), which let the
  // advertised contract and the accepted contract drift; this closes that gap centrally.
  // Modeled as a ZodError so it flows through the SAME actionable-error formatter.
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const allowed = declared;
    if (allowed) {
      const unknownKeys = Object.keys(args).filter((k) => !allowed.has(k));
      if (unknownKeys.length > 0) {
        const zErr = new z.ZodError([
          {
            code: 'unrecognized_keys',
            keys: unknownKeys,
            path: [],
            message: `Unrecognized key(s) in object: ${unknownKeys.map((k) => `'${k}'`).join(', ')}`,
          },
        ]);
        // Thread the branch's DECLARED REQUIRED param names so the actionable error names the
        // params that ARE required (Change B) — not just the bad one.
        throw new ToolValidationError(formatZodErrorMessage(toolName, zErr, requiredKeys(schema), args));
      }
    }
  }

  // SCHEMA-DRIVEN PARAM COERCION. Runs AFTER synonym/id normalization (so it
  // sees canonical names) and AFTER the strict-key check (so it never coerces a key that is
  // about to be rejected), and BEFORE .parse() so the validator judges real typed values.
  // Deny-by-default: anything not unambiguously convertible arrives at .parse() as the
  // original string and is rejected LOUDLY. See coerceArgsToDeclaredTypes.
  args = coerceArgsToDeclaredTypes(schema, args);

  try {
    return schema.parse(args);
  } catch (error) {
    if (error instanceof z.ZodError) {
      // ACTIONABLE ERRORS: drive a self-correcting message
      // from the structured zod issues — field + allowed values/expected type + a
      // corrected-call EXAMPLE — at this CENTRAL seam (not 30 bespoke strings). The
      // "Validation failed for <tool>" prefix + field names are preserved so existing
      // contract assertions stay green.
      throw new ToolValidationError(formatZodErrorMessage(toolName, error, undefined, args));
    }
    throw error;
  }
}

/**
 * Validation middleware for MCP requests
 * @param toolName Name of the MCP tool
 * @param args Arguments to validate
 */
export function validationMiddleware(toolName: string, args: any) {
  try {
    const validatedArgs = validateToolArguments(toolName, args);
    return {
      success: true,
      data: validatedArgs,
      error: null
    };
  } catch (error) {
    const err = error as Error;
    return {
      success: false,
      data: null,
      error: err.message
    };
  }
}

/**
 * ID-param alias map (MCP-2026 rebuild Phase 1). Each pair is [legacyName → unifiedName]:
 * the drifted legacy record-handle names the rebuild's `$defs.Ref` unifies onto `id`
 * (and the bulk list onto `ids`). See normalizeIdSynonyms().
 */
const ID_PARAM_ALIASES: ReadonlyArray<readonly [legacy: string, unified: string]> = [
  ['contextId', 'id'],
  ['decisionId', 'id'],
  ['taskId', 'id'],
  ['task_ids', 'ids'],
];

/**
 * Accept the unified `id`/`ids` handle names on the ops that (in Phase 1) still DECLARE a
 * legacy `contextId`/`decisionId`/`taskId`/`task_ids` name — WITHOUT changing the advertised
 * surface (the legacy name stays the zod-declared + advertised canonical, so the tools/list
 * wire is byte-identical). For each pair, only when the op declares the LEGACY name: if the
 * caller supplied the unified alias (and not the legacy one), rewrite it onto the legacy name.
 * Old names keep working natively (the schema declares them); this only ADDS acceptance of
 * `id`/`ids`. Scoped to legacy-declaring ops so `id`-native ops (context_search, get_links)
 * are untouched. Non-mutating on the caller's object (clones on first rewrite).
 * (Phase 2 flips the declared canonical to `id` and this seam maps the legacy names inward.)
 */
function normalizeIdSynonyms(args: any, declared: Set<string>): any {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  let out = args;
  for (const [legacy, unified] of ID_PARAM_ALIASES) {
    if (!declared.has(legacy)) continue; // pair applies only to ops declaring the legacy name
    if (out[unified] !== undefined && out[legacy] === undefined) {
      if (out === args) out = { ...args }; // clone before first mutation
      out[legacy] = out[unified];
      delete out[unified];
    }
  }
  return out;
}

/**
 * TOOL-SCOPED PARAM SYNONYMS (MCP-2026 rebuild Phase 3).
 * The Phase-3 gateway canary surfaced the only recurring genuine first-call miss on the
 * gateway surface: the blind model reaches for the INTUITIVE param name. project.switch is
 * given `name` (the tool declares `project`); decision.record is given `type` (the tool
 * declares `decisionType`) — both then strict-key-rejected ("Unknown parameter"). Accept
 * the intuitive name as an ADDITIVE alias, SCOPED per opId (keyed by toolName) so it can
 * never bleed onto a sibling op that has a REAL param of that name:
 *   - project_switch `name`→`project`   — NOT project_create (its real `name` = the new
 *                                          project's name; project_create is absent here so
 *                                          it is never touched).
 *   - decision_record `type`→`decisionType` — NOT context_store / task_create (both declare
 *                                          a real `type`; absent here so never touched).
 * Each entry: toolName → [ [synonym, canonical], … ]. Additive/back-compat: the canonical
 * name keeps working natively (the schema declares it); this only ADDS acceptance of the
 * synonym. Mirrors the ID_PARAM_ALIASES precedent (a config table, not scattered branches).
 */
const TOOL_PARAM_SYNONYMS: Readonly<
  Record<string, ReadonlyArray<readonly [synonym: string, canonical: string]>>
> = {
  project_switch: [['name', 'project']],
  decision_record: [['type', 'decisionType']],
};

/**
 * Apply the tool-scoped param synonyms in TOOL_PARAM_SYNONYMS. For the given opId, for each
 * [synonym, canonical] pair: only when the caller supplied the synonym AND not the canonical,
 * rewrite the value onto the canonical name and drop the synonym. Ops absent from the table
 * (keyed by toolName) are returned untouched — so an op with a real param of that name (e.g.
 * project_create.name, context_store.type) is never remapped. Runs BEFORE the strict-key
 * check. Non-mutating on the caller's object (clones on first rewrite).
 */
function normalizeToolParamSynonyms(toolName: string, args: any): any {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const pairs = TOOL_PARAM_SYNONYMS[toolName];
  if (!pairs) return args;
  let out = args;
  for (const [synonym, canonical] of pairs) {
    if (out[synonym] !== undefined && out[canonical] === undefined) {
      if (out === args) out = { ...args }; // clone before first mutation
      out[canonical] = out[synonym];
      delete out[synonym];
    }
  }
  return out;
}

/**
 * Normalize AI-friendly synonym parameters to canonical names
 * Enables natural language parameter variations without breaking validation
 */
function normalizeDecisionSynonyms(toolName: string, args: any): any {
  const normalized = { ...args };

  if (toolName === 'decision_record') {
    // rationale synonyms
    if (args.reasoning && !args.rationale) normalized.rationale = args.reasoning;
    if (args.reason && !args.rationale) normalized.rationale = args.reason;
    if (args.why && !args.rationale) normalized.rationale = args.why;

    // impactLevel synonyms
    if (args.impact && !args.impactLevel) normalized.impactLevel = args.impact;
    if (args.severity && !args.impactLevel) normalized.impactLevel = args.severity;
    if (args.priority && !args.impactLevel) normalized.impactLevel = args.priority;

    // alternativesConsidered synonyms. `options` is ALSO the decision-inbox param
    // `[{key, label, pros, cons, recommended?}]`: it is the legacy alias only when no entry
    // carries `key` (a shape test, not a flag). A gateway call sends it as a JSON string, so
    // decode a JSON array first and judge the decoded value.
    const decoded = typeof args.options === 'string' ? tryJsonParse(args.options) : undefined;
    if (Array.isArray(decoded)) args = { ...args, options: (normalized.options = decoded) };
    const looksLikeInboxOptions = Array.isArray(args.options)
      && args.options.some((opt: any) => opt && typeof opt === 'object' && 'key' in opt);
    if (args.options && !args.alternativesConsidered && !looksLikeInboxOptions) {
      normalized.alternativesConsidered = Array.isArray(args.options)
        ? args.options.map((opt: any) => typeof opt === 'string'
            ? { name: opt, reasonRejected: 'Not selected' }
            : opt)
        : args.options;
      delete normalized.options;
    }
    if (args.alternatives && !args.alternativesConsidered) {
      normalized.alternativesConsidered = args.alternatives;
    }
    if (args.choices && !args.alternativesConsidered) {
      normalized.alternativesConsidered = args.choices;
    }

    // Clean up synonyms from normalized object
    delete normalized.reasoning;
    delete normalized.reason;
    delete normalized.why;
    delete normalized.impact;
    delete normalized.severity;
    delete normalized.priority;
    delete normalized.alternatives;
    delete normalized.choices;
  }

  if (toolName === 'decision_update') {
    // Back-compat / AI-friendly synonyms for the learning-loop fields. The tool
    // previously advertised `outcome`/`lessons`; accept them (and a few natural
    // variants) and map to the canonical param names the handler reads.
    if (args.outcome && !args.outcomeNotes) normalized.outcomeNotes = args.outcome;
    if (args.notes && !args.outcomeNotes) normalized.outcomeNotes = args.notes;
    if (args.lessons && !args.lessonsLearned) normalized.lessonsLearned = args.lessons;
    if (args.outcome_status && !args.outcomeStatus) normalized.outcomeStatus = args.outcome_status;

    delete normalized.outcome;
    delete normalized.notes;
    delete normalized.lessons;
    delete normalized.outcome_status;
  }

  if (toolName === 'decision_search') {
    // decisionType synonyms
    if (args.type && !args.decisionType) normalized.decisionType = args.type;

    // impactLevel synonyms
    if (args.impact && !args.impactLevel) normalized.impactLevel = args.impact;
    if (args.severity && !args.impactLevel) normalized.impactLevel = args.severity;

    // Clean up synonyms
    delete normalized.type;
    delete normalized.impact;
    delete normalized.severity;
  }

  return normalized;
}

export default validationMiddleware;
