/**
 * The read-only API-token scope (role `read`), as data.
 *
 * A `read` token may call only ops the op registry classifies `read`; every other op (write,
 * scope-switch, and any name the registry does not know) is refused with the code below.
 * The scope is enforced in ONE place, routeExecutor, which both transports reach.
 */
import type { ScopedTokenRole } from './punchTokenRoleConfig.js';

/** The api_tokens.role value that grants read-only access. */
export const READ_ONLY_TOKEN_ROLE = 'read' as const;

/**
 * Every role a transport can hand to routeExecutor: the punch-scoped roles plus `read`.
 * `full`, OAuth, the static token and the browser JWT carry none (undefined).
 */
export type CallerTokenRole = ScopedTokenRole | typeof READ_ONLY_TOKEN_ROLE;

/** The bracketed code in the refusal text; the status is the policy-refusal 403. */
export const READ_ONLY_REFUSAL = {
  code: 'TOKEN_SCOPE_READ_ONLY',
  status: 403,
} as const;
