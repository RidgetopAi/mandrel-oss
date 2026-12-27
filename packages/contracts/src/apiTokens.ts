/**
 * API token contract — the facts the Command backend (which MINTS tokens) and the mcp-server
 * (which VERIFIES them) must agree on. A token minted with a prefix or role the verifier does
 * not know is a silent auth failure, so each fact is declared once, here.
 */

/** Every API token starts with this; the verifier only looks up bearers that carry it. */
export const API_TOKEN_PREFIX = 'mdl_';

/** The role scopes a token can carry (the api_tokens_role_check constraint lists the same four). */
export const API_TOKEN_ROLES = ['full', 'worker', 'critic', 'read'] as const;

export type ApiTokenRole = (typeof API_TOKEN_ROLES)[number];

/** The role a token gets when none is asked for. */
export const API_TOKEN_DEFAULT_ROLE: ApiTokenRole = 'full';

/**
 * The digest rule, as data: sha256Hex is the lower-case hex SHA-256 of the whole plaintext,
 * prefix included.
 */
export const API_TOKEN_GOLDEN_VECTOR = {
  plaintext: 'mdl_golden-vector-not-a-real-token',
  sha256Hex: 'a1d5cfd6629b8bddf4dc4fbeb1311aa8773617109e89ba42820299ae0b1203b0',
} as const;
