/**
 * Dashboard sign-in contract — the values the Command backend and the mcp-server must agree on.
 */

/** The mcp-server's internal sign-in path: the Command backend calls it, the mcp-server serves it. */
export const DASHBOARD_SIGN_IN_PATH = '/internal/dashboard-auth/sign-in';

/**
 * principals.role of the instance principal (a non-human row). It never signs in and is never
 * linked to a human login; every reader filters it out with `role IS DISTINCT FROM`.
 */
export const DASHBOARD_SERVICE_ROLE = 'service';

/**
 * The dashboard username rule — one declaration the Command backend (profile validation) and the
 * mcp-server (provisioning a handle for a new owner) both read. A provisioned owner's handle must
 * satisfy the backend's rule, or the owner could never save their own profile.
 *
 * `charClass` is the body of a regex character class, written once; `pattern` is built from it.
 * Consumers that need the complement build it from `charClass` too — never a second literal.
 */
const USERNAME_CHAR_CLASS = 'A-Za-z0-9._-';

export const DASHBOARD_USERNAME_RULES = {
  minLength: 3,
  maxLength: 32,
  charClass: USERNAME_CHAR_CLASS,
  pattern: new RegExp(`^[${USERNAME_CHAR_CLASS}]+$`),
} as const;
