import { z } from 'zod';
import { isUuidOrShortId } from '../../utils/idResolver.js';
import { isValidUuid } from '../../utils/uuid.js';
import { RECALL_RESPONSE_FORMATS } from '../recallConfig.js';
import { EDGE_TYPES, EDGE_NODE_TYPES } from '../edgeTypes.js';
import { MAX_LINKS_PER_WRITE } from '../linksConfig.js';
import { ALTITUDES } from '../altitudeConfig.js';
import { BOOL_TRUE_STRINGS, BOOL_FALSE_STRINGS, INT_STRING_PATTERN, FLOAT_STRING_PATTERN } from '../paramCoercionConfig.js';
import { findArtifactSignatures, findArtifactSignaturesDeep, isReservedIdentityString } from '../../utils/inputHygiene.js';
import { METADATA_SCAN_MAX_REPORTED } from '../inputHygieneConfig.js';
import { findCredentialSignatures, findCredentialSignaturesDeep, describeCredentialSignatures } from '../../utils/credentialDetection.js';
import { CREDENTIAL_SCAN_MAX_REPORTED } from '../credentialDetectionConfig.js';
import { cap, transientCap } from '../fieldLimits.js';
import { validateMetadataArtifactRefs } from '../artifactRef.js';
import { validateMetadataCapture } from '../captureVocab.js';
import { validateMetadataGate } from '../gateMetadataVocab.js';

/**
 * SHORT-ID ACCEPTANCE: an id field that accepts EITHER a full UUID OR
 * an 8+-hex-char short id (the prefix our tool outputs are referenced by). Previously
 * these fields were strict `.uuid()`, which rejected the short form every reference uses
 * — a tool-only agent could not resolve a short id → full UUID through the public tools.
 *
 * This refinement still VALIDATES THE SHAPE (must be hex/uuid-shaped — non-hex garbage is
 * rejected here with an actionable message), it just no longer demands a FULL uuid. The
 * handler/db layer then resolves a short id → full UUID server-side (see idResolver.ts).
 * It plays correctly with strict mode: the field is declared + value-validated; only the
 * "must be a complete UUID" constraint is relaxed to "uuid OR short hex id".
 */
export const uuidOrShortId = () =>
  z.string().refine((v) => isUuidOrShortId(v), {
    message:
      'must be a full UUID or a short id (8+ hex characters — the prefix shown in 🆔 ID output). ' +
      'Non-hex values are not valid ids. If unsure, use a *_search/*_list tool to find the ' +
      'record and copy its full UUID.',
  });

/**
 * THE FENCING TOKEN — a FULL uuid, never a short id.
 *
 * `claimId` is NOT an id you look a record up by: it is the SERVER-MINTED lock key, compared
 * verbatim against `tasks.claim_id` (a `uuid` column, cast `$n::uuid` in every predicate). A
 * short-id prefix is therefore not a shorter way to say the same thing — it can never match,
 * and `uuidOrShortId()` would wave it through the edge only for Postgres to blow up on the
 * cast, surfacing as a raw driver error instead of the typed refusal this contract promises.
 * Half of a lock key is not a lock key.
 *
 * ONE helper used by every claimId param (task_update / cancel_task / claim / renew / release)
 * so the rule cannot drift per-site (guard the class, one source).
 *
 * WHY `isValidUuid` AND NOT zod's `.uuid()` — two reasons, both measured, not stylistic:
 *   1. utils/uuid.ts is this repo's SINGLE SOURCE for "what Postgres's uuid type accepts", and
 *      it exists precisely because a library `.uuid()` enforces the RFC-4122 version/variant
 *      nibbles and would OVER-REJECT real ids the DB stored and accepts. Rejecting a token the
 *      column holds would lock a legitimate holder out of its own claim.
 *   2. `.uuid()` is not free on the wire: it emits `"format": "uuid"` into the advertised
 *      inputSchema for all five claimId params — a real tools/list surface change (caught by
 *      toolSurfaceGolden.contract.test.ts) and surface budget spent, for a rule the runtime
 *      already enforces. A `.refine()` renders as plain `{"type":"string"}`, exactly like
 *      `uuidOrShortId()` — byte-identical surface, strictly tighter validation.
 */
export const claimToken = () =>
  z.string().refine((v) => isValidUuid(v), {
    message:
      'claimId must be the FULL uuid returned by task_claim (short ids are not accepted — it ' +
      'is a fencing token compared verbatim against the claim_id column, not a record handle ' +
      'you look up). Copy the `claimId` from the claim response, or re-claim the task to get ' +
      'a fresh one.',
  });

/**
 * BOUNDARY HYGIENE: wrap a free-text field schema so a value carrying RAW
 * (non-code-span) leaked tool-call XML is REJECTED at the edge with an actionable message,
 * instead of being silently stored as poison. A degraded client (long session / compaction
 * — a NORMAL condition for us and customers) leaked the raw serialized tool call into the
 * argument value; Mandrel is a memory product, so storing that corrupts every later read.
 *
 * Code-span aware (see utils/inputHygiene.ts): a signature QUOTED in backticks/fences as
 * documentation passes (this very task's description does exactly that) — only a raw,
 * un-quoted structural leak is rejected. Applied to every free-text CONTENT field across
 * task/context/decision writes (one helper, the whole class — not the one
 * reported field).
 */
export const toolXmlFreeText = (inner: z.ZodString) =>
  inner.refine((v) => findArtifactSignatures(v).length === 0, {
    error: (iss) =>
      `contains leaked tool-call XML (${findArtifactSignatures(iss.input as string).join(', ')}) — this looks ` +
      `like a raw serialized tool call bled into the value, not real content. Re-send just ` +
      `the intended text. (Quoting these tags as documentation inside \`backticks\` is fine.)`,
  });

/**
 * BOUNDARY HYGIENE, RULE 2: reject a value carrying a
 * STRUCTURALLY-IDENTIFIABLE credential. Mandrel is a memory product and a record is a
 * transcript, so our own a past incident ("the token never enters the transcript") applies to the
 * store itself — and until this task nothing here detected a credential in any field.
 *
 * HIGH PRECISION ONLY, and the message says what that means so a caller who trips it is not
 * left guessing. The message names the credential KIND, never the matched text.
 */
export const credentialFreeText = <T extends z.ZodTypeAny>(inner: T) =>
  inner.refine((v: unknown) => findCredentialSignatures(v).length === 0, {
    error: (iss) =>
      `contains what looks like a live credential (${describeCredentialSignatures(findCredentialSignatures(iss.input))}) ` +
      `— a stored record is a transcript, so a real secret must not be written into one. ` +
      `Remove or redact the value and re-send. (Only structurally-identifiable credentials ` +
      `are matched: a provider token PREFIX written as documentation, with no secret body ` +
      `after it, is fine.)`,
  });

/**
 * THE STORED-FREE-TEXT GUARD: both boundary-hygiene rules, applied wherever prose is stored.
 * The name is historical — every call site below still reads `artifactFreeText`, which
 * predates rule 2 — so it is stated here rather than left to be inferred: this wrapper now
 * enforces BOTH the leaked-tool-call-XML rule AND the credential rule. Composed once, so the
 * two rules cannot drift apart across ~40 call sites.
 */
export const artifactFreeText = (inner: z.ZodString) => credentialFreeText(toolXmlFreeText(inner));

/**
 * BOUNDARY HYGIENE: a free-form identity string (assignedTo / createdBy)
 * that must not be the literal word "null"/"undefined" — the tell of a degraded client
 * stringifying a JS null/undefined into the field (the incident stored assignedTo = the
 * STRING "null"). A bare z.string() accepts it; this rejects it with an actionable message.
 * The cap is applied by the caller (`.max(cap(...))`); this only adds the reserved-string
 * refinement, so it composes with the existing column-derived length bound.
 */
export const identityString = (inner: z.ZodString) =>
  inner.refine((v) => !isReservedIdentityString(v), {
    message:
      'is the literal string "null"/"undefined" — that is a stringified empty value, not an ' +
      'identity. Omit the field to leave it unset, or pass a real name/handle.',
  });

/**
 * Coerce a string-from-the-bridge boolean into a real boolean.
 *
 * THE BUG CLASS (string-from-bridge): MCP clients / the HTTP bridge serialize
 * everything as JSON strings, so a boolean param arrives as "true"/"false" (not a
 * real boolean). A bare z.boolean() then rejects it with "Expected boolean, received
 * string". And z.coerce.boolean() is WRONG here — it uses JS truthiness, so the
 * NON-EMPTY string "false" coerces to `true` (a silent correctness bug).
 *
 * THE FIX: an explicit preprocess that maps the documented string forms to real
 * booleans BEFORE validation, then validates as a boolean:
 *   "true"  | "1" | "yes" | "on"            (case-insensitive) -> true
 *   "false" | "0" | "no"  | "off" | ""      (case-insensitive) -> false
 * Real booleans pass through untouched. Any OTHER value is left as-is so the inner
 * z.boolean() still REJECTS garbage (e.g. "maybe") rather than silently defaulting.
 *
 * Reuse this for EVERY boolean tool param that can arrive over the bridge so the
 * "Expected boolean, received string" class can't reappear tool-by-tool.
 */
export const coerceBooleanValue = (v: unknown): unknown => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (BOOL_TRUE_STRINGS.includes(s)) return true;
    if (BOOL_FALSE_STRINGS.includes(s)) return false;
  }
  return v; // leave non-coercible values for z.boolean() to reject
};

export const coercedBoolean = () => z.preprocess(coerceBooleanValue, z.boolean());

/**
 * Coerce a string-from-the-bridge integer into a real number BEFORE validation —
 * the numeric sibling of coercedBoolean(). Same root cause: the HTTP bridge / MCP
 * clients serialize args as JSON, so a numeric param (limit/offset) can arrive as
 * the STRING "20" rather than the number 20, and a bare z.number() would reject it.
 *
 * Conservative: only a string that is a clean base-10 integer is converted; anything
 * else (real number passes straight through; "abc", "1.5", "") is left untouched so
 * the inner z.number().int() still REJECTS garbage rather than silently defaulting.
 * Pass the inner schema (with .min/.max/.default) so each call sites its own bounds.
 */
export const coerceIntValue = (v: unknown): unknown => {
  if (typeof v === 'string') {
    const s = v.trim();
    if (INT_STRING_PATTERN.test(s)) return parseInt(s, 10);
  }
  return v; // number passes through; non-integer string left for z.number() to reject
};

export const coercedInt = (inner: z.ZodTypeAny) => z.preprocess(coerceIntValue, inner);

/**
 * Coerce a string-from-the-bridge decimal into a real number BEFORE validation — the float
 * sibling of coercedInt(). Same root cause: a numeric param (e.g. a confidence floor) can
 * arrive as the STRING "0.5" rather than 0.5. Conservative: only a clean decimal/integer
 * string is converted; anything else is left for the inner z.number() to reject.
 */
export const coerceFloatValue = (v: unknown): unknown => {
  if (typeof v === 'string') {
    const s = v.trim();
    if (FLOAT_STRING_PATTERN.test(s)) return parseFloat(s);
  }
  return v; // number passes through; garbage left for z.number() to reject
};

export const coercedFloat = (inner: z.ZodTypeAny) => z.preprocess(coerceFloatValue, inner);

// Base validation schemas
//
// ARTIFACT REFERENCES — THE WRITE BOUNDARY.
//
// `metadata` is a free-form jsonb bag on TEN write boundaries (context store/update, project
// create/update, decision record/update, task create/update/bulk_update, link). One RESERVED
// key inside it is not free-form: the artifact-reference array
// (ARTIFACT_REF_CONFIG.metadataKey, default `artifacts`), which states WHERE an external
// artifact lives, WHAT its identity is, and HOW to verify it — Mandrel never stores the bytes.
//
// A malformed reference is REJECTED here, loudly, rather than stored: a silently-accepted bad
// artifact ref is WORSE than no ref, because it reads as verified provenance. So is a
// reference that CONTRADICTS ITSELF (an `observed` identity that disagrees with the expected
// hash/head) — validateMetadataArtifactRefs blocks that too, which is what makes a hash
// mismatch a stop rather than a warning.
//
// GUARDING THE CLASS, NOT THE INSTANCE: this lives on the ONE shared
// `baseMetadata` definition, so all ten boundaries are covered by construction and a
// boundary added later inherits the guard for free — there is no per-boundary copy to drift.
// Metadata carrying no artifact key is untouched (zero behaviour change for every other write).
export const baseMetadata = z
  .record(z.string(), z.any())
  .superRefine((meta, ctx) => {
    for (const message of validateMetadataArtifactRefs(meta)) {
      ctx.addIssue({ code: 'custom', message });
    }
    // THE SECOND RESERVED KEY (P4 L1): `metadata.capture`,
    // the AUTHOR-DECLARED "how do I know this" block. It rides the SAME shared definition for
    // the SAME reason the artifact rule does — all ten write boundaries are covered by
    // construction, and a boundary added later inherits it with no copy to drift.
    //
    // The only thing enforced is the SHAPE OF THE FIELD ITSELF: a status must be from the
    // vocabulary, and `verified` must carry its evidence. Nothing here requires anyone to
    // write a capture block; metadata without one is untouched. That distinction is the
    // whole scope boundary of this layer.
    for (const message of validateMetadataCapture(meta)) {
      ctx.addIssue({ code: 'custom', message });
    }
    // THE THIRD RESERVED KEY: `metadata.gate`, the gate RUN — an exit code
    // and the ref it was measured on. It rides this SAME shared definition for the SAME
    // reason the two above do: all ten write boundaries are covered by construction.
    //
    // It differs from those two in WHY it is needed. `capture` was a NEW field given a shape
    // before anyone wrote one; `gate` was specced by captureVocab's REVIEW VERDICT shape,
    // shipped with no validator, and drifted — five spellings of the exit code and prose
    // sitting in the numeric field, measured on prod (counts in gateMetadataVocab.ts). The
    // read side had to grow a recognizer to cope, which is the class this closes at source.
    //
    // Only the THREE reserved sub-fields are typed (exit code / ref / run) plus their measured
    // mis-spellings; every other sub-key of the block stays free-form. Nothing here rewrites
    // or migrates a stored record — validation sees the caller's param only.
    for (const message of validateMetadataGate(meta)) {
      ctx.addIssue({ code: 'custom', message });
    }
    // THE FOURTH RULE ON THIS DEFINITION: the SAME leaked-tool-call-XML
    // hygiene the prose fields carry, applied to the WHOLE metadata subtree.
    //
    // THE HOLE IT CLOSES: `content` / `title` / `description` are wrapped in
    // artifactFreeText; `metadata` was not scanned at all. P4 L1 then made that the field we
    // actively push raw tool output into — its contract tells agents to cite "the command and
    // its output" in `metadata.capture.evidence`. So the field with the MOST tool output had
    // the LEAST hygiene of anything on the record.
    //
    // WHY THE WHOLE SUBTREE AND NOT `capture.evidence` (CLASSES.md C3 — name the population):
    // `evidence` is the key somebody happened to report. `metadata` is a free-form bag, so a
    // named-key check guards the shapes we remembered and passes the sibling invented next
    // quarter. The population here is EVERY string reachable in the bag, at any depth, in
    // objects and arrays alike — which needs no edit when a new reserved key appears.
    //
    // WHAT THIS ACCEPTS AND WHAT IT REFUSES — stated exactly, because `evidence` is command
    // output by design and a reader will trust this instead of re-measuring it. The predicate
    // is the IDENTICAL code-span-aware `findArtifactSignatures` the prose fields use:
    //   PASSES — ordinary command output, and a signature deliberately quoted in backticks.
    //     Confirmed against 20 adversarial controls (vitest output, heredocs, `awk` with bare
    //     angle brackets, HTML, a `<T,>` diff hunk, base64, mermaid, jest snapshots, git
    //     conflict markers, a 4000-line log).
    //   REFUSED — an XML-BEARING CAPTURE that contains one of the wrapper tags un-quoted. An
    //     RSS/Atom feed, a pom.xml, an Ant build.xml, a WSDL annotation and a Jenkins job
    //     config all carry `</description>`, and pasting one raw is rejected. That is a REAL
    //     false positive, not a hypothetical; the remedy is backticks or a fenced block.
    // This is NOT a new class: the identical payload is already refused in `contexts.content`
    // on this same tree, so the vocabulary is pre-existing and shipping. Applying the house
    // rule consistently is this change; narrowing the vocabulary would change `content` too
    // and is a product decision recorded separately, not something to patch here.
    const scan = findArtifactSignaturesDeep(meta);
    if (scan.findings.length > 0) {
      const shown = scan.findings.slice(0, METADATA_SCAN_MAX_REPORTED);
      const named = shown
        .map((f) => `metadata${f.path ? `.${f.path}` : ''} (${f.signatures.join(', ')})`)
        .join('; ');
      const more =
        scan.findings.length > shown.length
          ? ` …and ${scan.findings.length - shown.length} more`
          : '';
      ctx.addIssue({
        code: 'custom',
        message:
          `contains leaked tool-call XML at ${named}${more} — this looks like a raw serialized ` +
          `tool call bled into the value, not real content. Re-send just the intended text. ` +
          `(Quoting these tags as documentation inside \`backticks\` is fine.)`,
      });
    } else if (scan.truncated) {
      // THE THIRD STATE, given its own branch (CLASSES.md C1): the walk hit its depth/node
      // bound, so part of the bag was NEVER LOOKED AT. Reporting that as clean is exactly the
      // failure where "could not measure" is silently spelled "no". This DOES refuse callers:
      // a bag nested deeper than METADATA_SCAN_MAX_DEPTH, or one holding more than
      // METADATA_SCAN_MAX_NODES nodes (a ~5000-element array reaches it, and a
      // machine-generated bag can), is rejected rather than stored unscanned. Both bounds are
      // config, so the fix for a legitimate caller that trips one is to raise the bound — not
      // to let an unscanned bag through.
      ctx.addIssue({
        code: 'custom',
        message:
          'is too deeply nested or too large to be scanned for leaked tool-call XML, so it ' +
          'cannot be accepted — an unscanned bag is not a clean bag. Flatten it, or move the ' +
          'bulk into an artifact reference.',
      });
    }
    // THE FOURTH RULE ON THIS DEFINITION: CREDENTIALS.
    //
    // THE HOLE IT CLOSES: nothing in this repo had ever detected a credential in ANY stored
    // field. The tool-XML rule above is not secret-scanning — it matches seven structural
    // wrapper tags from the 2026-07-17 degraded-client incident, and a synthetic credential
    // placed in `metadata.capture.evidence` stored successfully with it in force. Meanwhile
    // the P4 L1 capture contract INSTRUCTS agents to paste "the command and its output" here,
    // which is exactly where a token appears.
    //
    // WHY THE SAME SUBTREE WALK: identical reasoning to the rule above (CLASSES.md C3 — name
    // the population). `evidence` is the key somebody reported; `metadata` is a free-form bag.
    // The population is every string reachable in it, at any depth, and it needs no edit when
    // a new reserved key appears. Both rules share ONE walker (utils/inputHygiene.scanStringsDeep)
    // so they cannot drift in bounds or in truncation semantics.
    //
    // WHAT THIS ACCEPTS AND WHAT IT REFUSES — the ACCEPT half is the load-bearing one here,
    // because this field is command output by design and an over-broad scanner is the failure
    // mode (a scanner that cries wolf gets disabled, and then we have a guard that reads as
    // protection while providing none — an earlier decision rejected entropy detection for
    // exactly this reason):
    //   PASSES — ordinary command output, git shas, uuids, base64 payloads, docker sha256
    //     digests, diff hunks, `-----BEGIN CERTIFICATE-----` / `PUBLIC KEY` blocks, an env-var
    //     NAME, and `Authorization: Bearer $TOKEN` / `<token>` / `SCREAMING_SNAKE` placeholders.
    //   REFUSED — a provider token prefix followed by a real secret body, a PEM PRIVATE key
    //     header, and `Authorization: Bearer` carrying a token-shaped value.
    //   ACCEPTED MISS, on purpose — a bare hex/base64 blob with no structural marker.
    // The vocabulary is config/credentialDetectionConfig.ts; the controls are executed in
    // tests/credentialHygiene.unit.test.ts rather than asserted in this comment.
    //
    // NOTE THE MESSAGE NAMES A KIND, NEVER A VALUE: the detector returns ids, so
    // rejecting a leaked secret cannot itself echo the secret into the transcript.
    const credentialScan = findCredentialSignaturesDeep(meta);
    if (credentialScan.findings.length > 0) {
      const shown = credentialScan.findings.slice(0, CREDENTIAL_SCAN_MAX_REPORTED);
      const named = shown
        .map(
          (f) =>
            `metadata${f.path ? `.${f.path}` : ''} (${describeCredentialSignatures(f.matches)})`,
        )
        .join('; ');
      const more =
        credentialScan.findings.length > shown.length
          ? ` …and ${credentialScan.findings.length - shown.length} more`
          : '';
      ctx.addIssue({
        code: 'custom',
        message:
          `contains what looks like a live credential at ${named}${more} — a stored record is ` +
          `a transcript, so a real secret must not be written into one. Remove or redact the ` +
          `value and re-send. (Only structurally-identifiable credentials are matched: a ` +
          `provider token PREFIX with no secret body after it is fine.)`,
      });
    }
    // No separate truncation branch: the walk is the SAME walk, with the same bounds, so a
    // truncated bag has already been refused by the tool-XML rule above. Adding a second
    // rejection here would only duplicate that message, never change the verdict — and the
    // contract that keeps it true (both rules use one walker) is asserted executably in
    // tests/credentialHygiene.unit.test.ts, not left to this comment.
  })
  .optional();
// RECALL payload control (T1 item 1): the read tools accept response_format to choose
// concise (default, truncated) vs detailed (full content). Enum sourced from the single
// config constant so the schema, route, and docs can't drift. Optional → route defaults
// to concise via RECALL_DEFAULT_FORMAT.
export const recallResponseFormat = z.enum(RECALL_RESPONSE_FORMATS);
// THE ONE VOLUME VOCABULARY (SEARCH P3). Derived from
// config/altitudeConfig.ALTITUDES so the zod validator, the advertised inputSchema, the
// routes and the projection cannot drift — there is exactly one list. Every read tool that
// returns records takes THIS enum under THIS name; `response_format` above survives only as
// a DEPRECATED ALIAS for callers already in flight.
export const altitudeEnum = z.enum(ALTITUDES as unknown as [string, ...string[]]);
// `projects.name` is the only column this alias guards (the dead naming_* schemas that
// also used it were deleted in the MCP-2026 rebuild Phase 1).
export const baseName = z.string().min(1).max(cap('projects.name'));
// `projects.description` — a TEXT column. Was .max(2000), an invented limit.
// BOUNDARY HYGIENE: a project description is stored prose on the same
// memory surface as a context body, so it carries the same leaked-XML rule.
export const baseDescription = artifactFreeText(z.string().max(cap('projects.description'))).optional();
// tags are an unbounded text[] on every table — these are transient anti-abuse guards.
//
// ── WHY THERE ARE TWO OF THESE ────────────────────────────────────────────
// `tags` was the LAST stored free-text field with no hygiene at all — not even the tool-XML
// rule every other stored string has carried since an earlier task. It stayed open because ONE
// definition served two opposite jobs: the tags you WRITE onto a record, and the tags you
// FILTER a search by. Wrapping the single shared definition would have made `context_search`
// THROW on a signature-bearing filter value — refusing to let you SEARCH for the poison you
// are trying to find. An earlier Builder correctly declined to make that call unilaterally;
// an earlier decision authorizes the split.
//
// The split is the fix, and the names carry the distinction so a new boundary cannot pick the
// wrong one by accident:
//   baseTagsWrite  — PERSISTED. Same hygiene as every other stored string.
//   baseTagsFilter — a READ predicate, never stored. Anti-abuse caps only, no hygiene, on
//                    purpose: a filter is a question about the store, not an addition to it.
export const baseTagsFilter = z
  .array(z.string().max(transientCap('tagLength')))
  .max(transientCap('tagCount'))
  .optional();
export const baseTagsWrite = z
  .array(artifactFreeText(z.string().max(transientCap('tagLength'))))
  .max(transientCap('tagCount'))
  .optional();
export const baseQuery = z.string().min(1).max(transientCap('searchQuery'));
// SHARED numeric bases — bridge-safe by construction. Both are reused by several tools
// (baseLimit: context.search / decision.search / task.list / smart_search; baseRelevanceScore:
// context.store / context.update), so the coercion belongs HERE, once, not at each use.
export const baseLimit = coercedInt(z.number().int().min(1).max(100).default(10));
export const baseRelevanceScore = coercedFloat(z.number().min(0).max(10).optional());

// TYPED-EDGE enums — DERIVED from the single-source domain (config/edgeTypes.ts) so the
// zod validator, the model-facing inputSchema, AND the DB CHECK can never drift. Hoisted
// here (above the schemas that use them) so both the explicit link/unlink/get_links tools
// AND the first-class `links` write param (T5a) share ONE definition.
export const edgeTypeEnum = z.enum(EDGE_TYPES as unknown as [string, ...string[]]);
export const edgeNodeTypeEnum = z.enum(EDGE_NODE_TYPES as unknown as [string, ...string[]]);

// FIRST-CLASS `links` WRITE PARAM (T5a): an optional array on
// context_store / decision_record. Each element is EITHER an explicit edge spec OR a
// shorthand referent. The union is non-strict on extra keys at the spec level (the
// service's normalizeLinkSpec is the authority on which form a spec is); we validate the
// SHAPES the tool documents and reject the rest with an actionable message. The array
// bound derives from MAX_LINKS_PER_WRITE (config — no hardcoded variable).
//   (a) EXPLICIT : { edgeType, to, toType }
//   (b) SHORTHAND: { task } | { decision } | { context }  → informs / decided_by / learned_from
export const explicitLinkSpec = z.object({
  edgeType: edgeTypeEnum,
  to: uuidOrShortId(),
  toType: edgeNodeTypeEnum,
});
export const shorthandTaskLink = z.object({ task: uuidOrShortId() });
export const shorthandDecisionLink = z.object({ decision: uuidOrShortId() });
export const shorthandContextLink = z.object({ context: uuidOrShortId() });
export const linkSpecSchema = z.union([
  explicitLinkSpec,
  shorthandTaskLink,
  shorthandDecisionLink,
  shorthandContextLink,
]);
export const linksParam = z.array(linkSpecSchema).max(MAX_LINKS_PER_WRITE).optional();
