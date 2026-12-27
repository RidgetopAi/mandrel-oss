/**
 * CAPTURE POLICY — the ONLY hand-written input to the guidance block served at
 * GET /api/v2/meta/guidance (an earlier decision Option B / D5 part 1).
 *
 * Everything else the block says — op names, gateway spelling, descriptions, record
 * shapes, context types — is read LIVE from OP_REGISTRY / CAPTURE_RECORD_SHAPES by
 * services/guidanceBlock.ts. What a registry cannot know is JUDGMENT: what is worth
 * storing, what is not, and at what grain. That is all this file holds, and each rule is
 * KEYED BY opId (+ optional contextType) so guidanceBlock.contract.test.ts can prove the
 * key resolves to a real, advertised op and a real context type. A rule keyed to a
 * renamed/removed op therefore fails the build instead of rotting into prose.
 */

/** The three kinds of judgment a rule can express. */
export type CapturePolicyKind = 'worth-storing' | 'not-worth-storing' | 'grain';

export interface CapturePolicyRule {
  /** The op the rule governs. MUST be in OP_BY_ID and on the default gateway surface (guarded). */
  readonly opId: string;
  /** For context_store rules: the `type` it governs. MUST be in CONTEXT_TYPES (guarded). */
  readonly contextType?: string;
  readonly kind: CapturePolicyKind;
  /** The judgment itself, in the imperative, as short as it can honestly be. */
  readonly rule: string;
}

export const CAPTURE_POLICY_RULES: readonly CapturePolicyRule[] = Object.freeze([
  {
    opId: 'context_store', contextType: 'completion', kind: 'worth-storing',
    rule: 'One run report per task: what you did, how you tested it, what is verified versus merely changed, what blocked you.',
  },
  {
    opId: 'context_store', contextType: 'completion', kind: 'grain',
    rule: 'One record per completed unit of work. Do not write a progress record per tool call or per edit.',
  },
  {
    opId: 'context_store', contextType: 'error', kind: 'worth-storing',
    rule: 'A defect with its cause and the class it belongs to, written when you understand the cause.',
  },
  {
    opId: 'context_store', contextType: 'error', kind: 'not-worth-storing',
    rule: 'A typo, a failed attempt you already corrected, or an error whose cause you never found.',
  },
  {
    opId: 'context_store', contextType: 'note', kind: 'not-worth-storing',
    rule: 'Anything the repository, its tests or its git history already says; a restatement of the task; transcript narration.',
  },
  {
    opId: 'context_store', contextType: 'handoff', kind: 'worth-storing',
    rule: 'State the next agent cannot recover alone: what is half-done, what you ruled out, what to run first.',
  },
  {
    opId: 'decision_record', kind: 'worth-storing',
    rule: 'A choice between real alternatives that someone will later ask "why", with the alternatives you rejected.',
  },
  {
    opId: 'decision_record', kind: 'not-worth-storing',
    rule: 'A routine implementation detail with no alternative worth naming.',
  },
  {
    opId: 'decision_update', kind: 'worth-storing',
    rule: 'The observed outcome, once the decided thing has been built and measured.',
  },
  {
    opId: 'task_create', kind: 'grain',
    rule: 'One task per independently verifiable outcome; not one per step of a single change.',
  },
  {
    opId: 'context_artifact', kind: 'worth-storing',
    rule: 'A pointer to evidence that lives elsewhere (file, log, commit) instead of pasting its bytes.',
  },
]);

/**
 * How a write's branch membership is reported — the spine's RESPONSE CHANNEL. The threading
 * half of the spine is read from branch_open's registry description; this sentence is the
 * one fact about write RESPONSES that no op description states.
 */
export const GUIDANCE_RESPONSE_CHANNEL =
  'Every write response reports its branch membership (stamped onto the open branch, or an offer to open one) — read it there; do not poll after each write.';

/** Env knob: the pre-action floor's token budget (chars/4 proxy). Declared in .env.example. */
export const GUIDANCE_FLOOR_MAX_TOKENS_ENV = 'MANDREL_GUIDANCE_FLOOR_MAX_TOKENS';
export const GUIDANCE_FLOOR_MAX_TOKENS_DEFAULT = 80;

/** The configured floor budget, read at call time so tests and ops can move it. */
export function getGuidanceFloorMaxTokens(): number {
  const raw = process.env[GUIDANCE_FLOOR_MAX_TOKENS_ENV]; // env-read: MANDREL_GUIDANCE_FLOOR_MAX_TOKENS
  if (raw === undefined || raw === '') return GUIDANCE_FLOOR_MAX_TOKENS_DEFAULT;
  const v = Number(raw);
  return Number.isInteger(v) && v > 0 ? v : GUIDANCE_FLOOR_MAX_TOKENS_DEFAULT;
}

/** The chars→tokens proxy used for the floor budget. */
export const GUIDANCE_CHARS_PER_TOKEN = 4;
