import { normalizeActor } from './actorRegistry.js';

/**
 * punchMergeRuleConfig — the CANONICAL BUILD / VERDICT FIELD SHAPES and the MERGE RULE
 * (an earlier decision phase P2b). Builds on the P2a stage rules in
 * taskStageConfig.ts (same MANDREL_PUNCH_RULES mode).
 *
 * `metadata.punch.build   {sha, actor, role}` — written when a punch moves to verifying.
 * `metadata.punch.verdict {result, sha, actor, role}` — the critic's verdict.
 * `role` is a declared string (worker, critic, human, ...). It is a LABEL, not an identity: one
 * agent can declare any two roles, so the rule compares ACTORS. `actor` is the
 * authenticated actor that wrote the block — the handler stamps it from the call's derived
 * actor (stampAuthenticatedActor), overriding the payload; an in-process caller with no
 * derivable actor keeps its declared one.
 *
 * `credential` (optional) is the SCOPED ROLE OF THE API TOKEN that wrote the block
 * (worker | critic). Only the server sets it: a scoped token's write is stamped with its
 * credential's role (and its actor is the token's own identity, not the X-Actor-ID header); on
 * every other write (full token, OAuth, static bearer, in-process) any `credential` in the payload
 * is STRIPPED, so a client can never claim one.
 *
 * THE MERGE RULE, on a move to `merged`: verdict.result = PASS, verdict.sha = build.sha, and the
 * writers differ — when BOTH blocks carry a `credential`, their credentials must differ (the
 * header-declared actor names are not consulted: one owner's worker and critic tokens share a
 * principal and a client can send any X-Actor-ID); otherwise verdict.actor differs from build.actor. A missing field is a failed check reported as
 * missing, never a crash.
 *
 * THE EVIDENCE RULE, on a move verifying -> `evidence`: the SAME checks as the merge rule — a PASS
 * verdict whose sha matches the build sha, written by a DISTINCT writer (credentials when both
 * carry one, else normalized actor names) — must already be on the row. While a
 * punch SITS at `evidence`, every write whose resulting metadata.punch would fail that rule is
 * refused too (evidenceHoldApplies), so a verdict cannot be deleted/flipped in place.
 * `build.actor` / `verdict.actor` are stamped through actorRegistry.normalizeActor (the sessions /
 * claims normalizer) and the name comparison normalizes BOTH sides, so old mixed-case records
 * compare correctly. Declared once here; the validator, the handler and the tests all read this file.
 */

/** Stage a move into which is judged by the merge rule. */
export const PUNCH_MERGE_STAGE = 'merged';

/** Stage a move INTO which (from verifying) is judged by the evidence rule. */
export const PUNCH_EVIDENCE_STAGE = 'evidence';
/** The stage the evidence rule is judged FROM: only a verifying -> evidence move needs a verdict. */
export const PUNCH_EVIDENCE_FROM_STAGE = 'verifying';

/**
 * Whether a write against a row currently at `currentStage`, LANDING in `landingStage`, must be
 * re-judged by the evidence rule: the row sits at evidence and stays there (a move out of
 * evidence is judged by the stage/merge rules instead). an earlier Task.
 */
export function evidenceHoldApplies(currentStage: string | undefined | null, landingStage: string | undefined | null): boolean {
  return currentStage === PUNCH_EVIDENCE_STAGE && (landingStage === undefined || landingStage === null || landingStage === PUNCH_EVIDENCE_STAGE);
}

/** `metadata.punch.build` / `metadata.punch.verdict` keys under `metadata.punch`. */
export const PUNCH_BUILD_KEY = 'build';
export const PUNCH_VERDICT_KEY = 'verdict';

/** `verdict.result` legal values. */
export const PUNCH_VERDICT_RESULTS = ['PASS', 'FAIL', 'UNMEASURED'] as const;
export type PunchVerdictResult = (typeof PUNCH_VERDICT_RESULTS)[number];

/** The verdict result that satisfies the merge rule. */
export const PUNCH_VERDICT_PASS: PunchVerdictResult = 'PASS';

/** Canonical field names of each block (all required, all non-empty strings). */
export const PUNCH_BUILD_FIELDS = ['sha', 'actor', 'role'] as const;
export const PUNCH_VERDICT_FIELDS = ['result', 'sha', 'actor', 'role'] as const;
/** Optional server-stamped field naming the credential's scoped role (see header). */
export const PUNCH_CREDENTIAL_FIELD = 'credential';
export const PUNCH_OPTIONAL_FIELDS = [PUNCH_CREDENTIAL_FIELD] as const;

/** Max length of any string field (sha, actor, role). */
export const PUNCH_EVIDENCE_FIELD_MAX_LENGTH = 200;

/** Names of the checks, as reported in a `mergeRule` block / refusal. */
export const MERGE_CHECKS = ['build-present', 'verdict-present', 'verdict-pass', 'sha-match', 'actor-differs'] as const;
export type MergeCheckName = (typeof MERGE_CHECKS)[number];

export interface MergeCheckFailure {
  check: MergeCheckName;
  reason: string;
}

/** The `mergeRule` block: each failed check. */
export interface MergeRuleReport {
  to: typeof PUNCH_MERGE_STAGE | typeof PUNCH_EVIDENCE_STAGE;
  passed: false;
  failed: MergeCheckFailure[];
}

/** Thrown when a build/verdict block written to metadata.punch is malformed. */
export class PunchEvidenceShapeError extends Error {
  readonly code = 'PUNCH_EVIDENCE_MALFORMED';
  constructor(tool: string, readonly problems: string[]) {
    super(`${tool}: refused — malformed metadata.punch evidence: ${problems.join('; ')}`);
    this.name = 'PunchEvidenceShapeError';
  }
}

/**
 * Refusal codes, one per rule. A caller must be able to tell which rule refused
 * it, so the evidence rule (verifying -> evidence) has its OWN code, distinct from the merge
 * rule's. Keyed by the rule's target stage; declared once, read by the error class and tests.
 */
export const PUNCH_MERGE_RULE_CODE = 'PUNCH_MERGE_RULE_FAILED';
export const PUNCH_EVIDENCE_RULE_CODE = 'PUNCH_EVIDENCE_RULE_FAILED';
export const PUNCH_RULE_REFUSAL_CODES: Readonly<Record<typeof PUNCH_MERGE_STAGE | typeof PUNCH_EVIDENCE_STAGE, string>> = {
  [PUNCH_MERGE_STAGE]: PUNCH_MERGE_RULE_CODE,
  [PUNCH_EVIDENCE_STAGE]: PUNCH_EVIDENCE_RULE_CODE,
};

/** Thrown by an `enforce`-mode refusal of a move to merged / evidence. Nothing has been written. */
export class PunchMergeRuleError extends Error {
  readonly code: string;
  constructor(
    tool: string,
    readonly failures: ReadonlyArray<{ taskId?: string; failed: MergeCheckFailure[] }>,
    readonly to: typeof PUNCH_MERGE_STAGE | typeof PUNCH_EVIDENCE_STAGE = PUNCH_MERGE_STAGE,
  ) {
    super(
      `${tool}: refused — move to ${to} failed ${to === PUNCH_MERGE_STAGE ? 'merge' : 'evidence'} rule: ` +
        failures
          .map((f) => `${f.taskId ? `task ${f.taskId.slice(0, 8)}: ` : ''}${f.failed.map((c) => `${c.check} (${c.reason})`).join(', ')}`)
          .join('; '),
    );
    this.name = 'PunchMergeRuleError';
    this.code = PUNCH_RULE_REFUSAL_CODES[to];
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateBlock(
  name: string,
  block: unknown,
  fields: readonly string[],
  problems: string[],
): void {
  if (block === null || block === undefined) return; // null deletes, undefined is silence
  if (!isObj(block)) {
    problems.push(`${name} must be an object with ${fields.join(', ')}`);
    return;
  }
  for (const f of fields) {
    const v = block[f];
    if (typeof v !== 'string' || v.trim() === '') {
      problems.push(`${name}.${f} must be a non-empty string`);
    } else if (v.length > PUNCH_EVIDENCE_FIELD_MAX_LENGTH) {
      problems.push(`${name}.${f} exceeds ${PUNCH_EVIDENCE_FIELD_MAX_LENGTH} characters`);
    }
  }
  if (block[PUNCH_CREDENTIAL_FIELD] !== undefined) {
    const c = block[PUNCH_CREDENTIAL_FIELD];
    if (typeof c !== 'string' || c.trim() === '' || c.length > PUNCH_EVIDENCE_FIELD_MAX_LENGTH) {
      problems.push(`${name}.${PUNCH_CREDENTIAL_FIELD} must be a non-empty string`);
    }
  }
  for (const k of Object.keys(block)) {
    if (!fields.includes(k) && !(PUNCH_OPTIONAL_FIELDS as readonly string[]).includes(k)) problems.push(`${name}.${k} is not a canonical field (expected ${fields.join(', ')})`);
  }
  if (name === PUNCH_VERDICT_KEY && typeof block.result === 'string'
      && !(PUNCH_VERDICT_RESULTS as readonly string[]).includes(block.result)) {
    problems.push(`${name}.result must be one of ${PUNCH_VERDICT_RESULTS.join(', ')} (got "${block.result}")`);
  }
}

/** Problems with the build/verdict blocks of an incoming punch object; [] when well-formed. */
export function evidenceShapeProblems(punch: Record<string, any> | undefined | null): string[] {
  if (!punch) return [];
  const problems: string[] = [];
  validateBlock(PUNCH_BUILD_KEY, punch[PUNCH_BUILD_KEY], PUNCH_BUILD_FIELDS, problems);
  validateBlock(PUNCH_VERDICT_KEY, punch[PUNCH_VERDICT_KEY], PUNCH_VERDICT_FIELDS, problems);
  return problems;
}

/** Throw PunchEvidenceShapeError when the incoming punch carries a malformed build/verdict. */
export function assertEvidenceShape(tool: string, punch: Record<string, any> | undefined | null): void {
  const problems = evidenceShapeProblems(punch);
  if (problems.length > 0) throw new PunchEvidenceShapeError(tool, problems);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/**
 * Stamp the AUTHENTICATED actor and CREDENTIAL onto the build / verdict block a call writes
 *. `actor` is the identity the caller resolved for stamping (a scoped
 * token's own principal, else context.actor); the payload's own `actor` is only a claim and is
 * overridden. `credential` is the scoped token role (undefined for every non-scoped caller):
 * it is written into the block, or — when undefined — any payload-supplied `credential` is
 * REMOVED so a client cannot forge one. A missing/anonymous actor leaves `actor` as declared
 * (in-process callers) but the credential rule still applies. Returns a copy.
 */
export function stampAuthenticatedActor(
  punch: Record<string, any> | undefined,
  actor: string | undefined | null,
  anonymous: string,
  credential?: string,
): Record<string, any> | undefined {
  if (!isObj(punch)) return punch;
  // Normalized through the shared actor normalizer, so stamps match sessions/claims.
  const stamped = normalizeActor(actor);
  const stampActor = !!stamped && stamped !== normalizeActor(anonymous);
  let out = punch;
  for (const key of [PUNCH_BUILD_KEY, PUNCH_VERDICT_KEY]) {
    if (!isObj(out[key])) continue;
    const { [PUNCH_CREDENTIAL_FIELD]: _claimed, ...rest } = out[key] as Record<string, unknown>;
    out = {
      ...out,
      [key]: { ...rest, ...(stampActor ? { actor: stamped } : {}), ...(credential ? { [PUNCH_CREDENTIAL_FIELD]: credential } : {}) },
    };
  }
  return out;
}

interface RuleShape {
  to: typeof PUNCH_MERGE_STAGE | typeof PUNCH_EVIDENCE_STAGE;
}

function evaluateRule(punch: Record<string, any> | undefined | null, shape: RuleShape): MergeRuleReport | null {
  const build = punch && isObj(punch[PUNCH_BUILD_KEY]) ? (punch[PUNCH_BUILD_KEY] as Record<string, unknown>) : undefined;
  const verdict = punch && isObj(punch[PUNCH_VERDICT_KEY]) ? (punch[PUNCH_VERDICT_KEY] as Record<string, unknown>) : undefined;
  const failed: MergeCheckFailure[] = [];

  const buildSha = str(build?.sha);
  const buildActor = str(build?.actor);
  const verdictSha = str(verdict?.sha);
  const verdictActor = str(verdict?.actor);

  if (!build || !buildSha || !buildActor) {
    const gone = !build ? 'metadata.punch.build is missing' : `metadata.punch.build is missing ${[!buildSha && 'sha', !buildActor && 'actor'].filter(Boolean).join(', ')}`;
    failed.push({ check: 'build-present', reason: gone });
  }
  if (!verdict) {
    failed.push({ check: 'verdict-present', reason: 'metadata.punch.verdict is missing' });
  } else {
    if (verdict.result !== PUNCH_VERDICT_PASS) {
      failed.push({ check: 'verdict-pass', reason: `verdict.result is ${verdict.result === undefined ? 'missing' : `"${String(verdict.result)}"`}, expected ${PUNCH_VERDICT_PASS}` });
    }
    if (!verdictSha || !verdictActor) {
      failed.push({ check: 'verdict-present', reason: `metadata.punch.verdict is missing ${[!verdictSha && 'sha', !verdictActor && 'actor'].filter(Boolean).join(', ')}` });
    }
  }
  if (buildSha && verdictSha && buildSha !== verdictSha) {
    failed.push({ check: 'sha-match', reason: `verdict.sha ${verdictSha} differs from build.sha ${buildSha}` });
  }
  const buildCred = str(build?.[PUNCH_CREDENTIAL_FIELD]);
  const verdictCred = str(verdict?.[PUNCH_CREDENTIAL_FIELD]);
  if (buildCred && verdictCred) {
    // Both writes were made with scoped tokens: compare the CREDENTIALS. Actor names are not
    // consulted (a header can say anything; one owner's two tokens share a principal).
    if (buildCred === verdictCred) {
      failed.push({ check: 'actor-differs', reason: `verdict and build were both written with a "${buildCred}" credential (the build and verdict credentials must differ)` });
    }
  } else if (buildActor && verdictActor && normalizeActor(buildActor) === normalizeActor(verdictActor)) {
    failed.push({ check: 'actor-differs', reason: `verdict.actor equals build.actor "${buildActor}" (roles are declared labels; the writing actors must differ)` });
  }
  return failed.length ? { to: shape.to, passed: false, failed } : null;
}

/** Evaluate the merge rule against the RESULTING `metadata.punch`. null when it passes. */
export function evaluateMergeRule(punch: Record<string, any> | undefined | null): MergeRuleReport | null {
  return evaluateRule(punch, { to: PUNCH_MERGE_STAGE });
}

/** Evaluate the evidence rule (verifying -> evidence) against the RESULTING `metadata.punch`. */
export function evaluateEvidenceRule(punch: Record<string, any> | undefined | null): MergeRuleReport | null {
  return evaluateRule(punch, { to: PUNCH_EVIDENCE_STAGE });
}
