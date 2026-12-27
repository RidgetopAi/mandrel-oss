/**
 * punchTokenRoleConfig — ROLE-SCOPED API TOKENS on punch build/verdict writes
 * (an earlier decision D6). Builds on the P2b merge rule
 * (punchMergeRuleConfig.ts), which compares `metadata.punch.build.role` with
 * `metadata.punch.verdict.role`. Those roles are SELF-DECLARED, so one agent could claim
 * both. A scoped token's role comes from the CREDENTIAL (api_tokens.role, migration 114):
 *
 *   worker  may write `metadata.punch.build` and move stages up to `verifying`; REFUSED if it
 *           writes `metadata.punch.verdict` or moves a punch to `evidence` / `merged`.
 *   critic  may write `metadata.punch.verdict` and move stages (verifying -> evidence, FAIL
 *           routes); REFUSED if it writes `metadata.punch.build`.
 *
 * For a scoped token the server STAMPS `build.role` / `verdict.role` from the token,
 * overriding whatever the payload said. `full` tokens, OAuth logins, static bearers and
 * in-process callers carry no scoped role and keep self-declared roles (backward compatible).
 *
 * MODES: a scoped token is an explicit grant, not a soft rule — the refusals and the stamp
 * apply in `observe` AND `enforce`; only MANDREL_PUNCH_RULES=off disables them.
 */

import { PUNCH_BUILD_KEY, PUNCH_VERDICT_KEY } from './punchMergeRuleConfig.js';
import { PUNCH_METADATA_KEY, PUNCH_RULES_CONFIG } from './taskStageConfig.js';

/** The scoped (non-`full`) roles a token can carry. */
export const SCOPED_TOKEN_ROLES = ['worker', 'critic'] as const;
export type ScopedTokenRole = (typeof SCOPED_TOKEN_ROLES)[number];

/** Per scoped role: the `metadata.punch` blocks it may NOT write. */
export const TOKEN_ROLE_REFUSED_BLOCKS: Record<ScopedTokenRole, readonly string[]> = {
  worker: [PUNCH_VERDICT_KEY],
  critic: [PUNCH_BUILD_KEY],
};

/** Per scoped role: the stages it may NOT move a punch to. */
export const TOKEN_ROLE_REFUSED_STAGES: Record<ScopedTokenRole, readonly string[]> = {
  worker: ['evidence', 'merged'],
  critic: [],
};

/** Per scoped role: the block whose `role` field the server stamps, and the value stamped. */
export const TOKEN_ROLE_STAMPS: Record<ScopedTokenRole, { block: string; role: string }> = {
  worker: { block: PUNCH_BUILD_KEY, role: 'worker' },
  critic: { block: PUNCH_VERDICT_KEY, role: 'critic' },
};

/** Thrown when a scoped token attempts a write its role does not allow. Nothing is written. */
export class PunchTokenRoleError extends Error {
  readonly code = 'PUNCH_TOKEN_ROLE_REFUSED';
  constructor(
    tool: string,
    readonly role: ScopedTokenRole,
    readonly problems: string[],
  ) {
    super(`${tool}: refused — this API token is scoped to role "${role}": ${problems.join('; ')}`);
    this.name = 'PunchTokenRoleError';
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface TokenRoleInput {
  /** The call's `stage` argument, if any. */
  stage?: string;
  /** The call's `punch` argument. */
  punch?: Record<string, any>;
  /** The call's `metadata` argument (may carry `metadata.punch`). */
  metadata?: Record<string, any>;
}

export interface TokenRoleOutput {
  punch?: Record<string, any>;
  metadata?: Record<string, any>;
}

/** Stamp one punch object; collect refusals. Returns a copy when anything was stamped. */
function processPunch(
  role: ScopedTokenRole,
  where: string,
  punch: Record<string, any> | undefined,
  problems: string[],
): Record<string, any> | undefined {
  if (!isObj(punch)) return punch;
  for (const block of TOKEN_ROLE_REFUSED_BLOCKS[role]) {
    if (punch[block] !== undefined) problems.push(`a ${role} token may not write ${where}.${block}`);
  }
  const stamp = TOKEN_ROLE_STAMPS[role];
  const written = punch[stamp.block];
  if (isObj(written)) return { ...punch, [stamp.block]: { ...written, role: stamp.role } };
  return punch;
}

/**
 * Apply the token-role scope to a punch write. `role` is the AMBIENT scoped role (undefined =
 * full / OAuth / static / in-process: returns the input untouched). Throws
 * PunchTokenRoleError listing every violation; otherwise returns the punch/metadata with
 * `build.role` / `verdict.role` stamped from the token. Call BEFORE the evidence shape check
 * so a scoped token may omit `role` from its payload.
 */
export function applyTokenRoleToPunchWrite(
  tool: string,
  role: ScopedTokenRole | undefined,
  input: TokenRoleInput,
): TokenRoleOutput {
  if (!role || PUNCH_RULES_CONFIG.mode === 'off') return { punch: input.punch, metadata: input.metadata };
  const problems: string[] = [];

  if (input.stage !== undefined && TOKEN_ROLE_REFUSED_STAGES[role].includes(input.stage)) {
    problems.push(`a ${role} token may not move a punch to stage "${input.stage}"`);
  }
  const punch = processPunch(role, 'punch', input.punch, problems);
  let metadata = input.metadata;
  if (isObj(metadata) && isObj(metadata[PUNCH_METADATA_KEY])) {
    const stamped = processPunch(role, `metadata.${PUNCH_METADATA_KEY}`, metadata[PUNCH_METADATA_KEY], problems);
    metadata = { ...metadata, [PUNCH_METADATA_KEY]: stamped };
  }
  if (problems.length > 0) throw new PunchTokenRoleError(tool, role, problems);
  return { punch, metadata };
}
