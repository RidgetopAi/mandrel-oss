/**
 * API tokens — the named config for MINTING per-user API tokens from Settings → API tokens.
 * The mcp-server VERIFIES them (mcp-server/src/config/apiTokenConfig.ts). The prefix, role
 * scopes, default role and golden digest vector are declared once, in @mandrel/contracts.
 */

import {
  API_TOKEN_PREFIX,
  API_TOKEN_ROLES,
  API_TOKEN_DEFAULT_ROLE,
} from '@mandrel/contracts';

export { API_TOKEN_GOLDEN_VECTOR } from '@mandrel/contracts';
export type { ApiTokenRole } from '@mandrel/contracts';

const intFromEnv = (name: string, fallback: number): number => {
  const raw = process.env[name]; // env-read: via-callers
  const n = raw === undefined ? NaN : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const API_TOKEN_CONFIG = {
  /** Every token starts with this, so a leaked one is recognizable on sight (and by a
   *  secret scanner), and the mcp-server only does a lookup for bearers that carry it. */
  prefix: API_TOKEN_PREFIX,
  /** Role scopes a token can be minted with. `full` is the default; `worker` / `critic` are
   *  enforced by the mcp-server on punch build/verdict writes; `read` may call read operations
   *  only (every write is refused). */
  roles: API_TOKEN_ROLES,
  defaultRole: API_TOKEN_DEFAULT_ROLE,
  /** CSPRNG bytes in the secret body (256 bits), rendered base64url (43 chars). */
  randomBytes: 32,
  /** Characters of the plaintext kept as the non-secret display prefix (`mdl_` + 8).
   *  8 base64url chars disclose 48 of the 256 random bits — enough to tell tokens
   *  apart in a list, nowhere near enough to matter. */
  displayPrefixLength: 12,
  /** Max length of a token's human label (matches the api_tokens.name column). */
  nameMaxLength: 100,
  /** Live (un-revoked, unexpired) tokens one user may hold at once. */
  maxActivePerUser: intFromEnv('MANDREL_API_TOKEN_MAX_PER_USER', 20),
  /** Optional expiry bounds for `expiresInDays` on create. Absent = never expires. */
  maxExpiresInDays: 3650,
  /** Create rate limit, keyed per authenticated user. Minting is a rare, deliberate act. */
  createRateLimit: {
    windowMs: 15 * 60 * 1000,
    max: intFromEnv('MANDREL_API_TOKEN_CREATE_RATE_MAX', 10),
  },
} as const;
