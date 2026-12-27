/**
 * apiTokenConfig — the named config for VERIFYING per-user API tokens on /mcp and
 * /mcp/tools/*.
 *
 * The tokens are MINTED by the Command backend (Settings → API tokens,
 * mandrel-command/backend/src/config/apiTokens.ts) and VERIFIED here. The prefix, role
 * scopes, default role and golden digest vector are declared once, in @mandrel/contracts.
 */

import {
  API_TOKEN_PREFIX,
  API_TOKEN_ROLES,
  API_TOKEN_DEFAULT_ROLE,
} from '@mandrel/contracts';

export { API_TOKEN_GOLDEN_VECTOR } from '@mandrel/contracts';
export type { ApiTokenRole } from '@mandrel/contracts';

export const API_TOKEN_CONFIG = {
  /**
   * Every API token starts with this. The verifier only consults the database for a
   * presented bearer that carries it, so static-token and OAuth-JWT callers never pay a
   * lookup.
   */
  prefix: API_TOKEN_PREFIX,
  /**
   * The role scopes a token can carry. `full` is the default; `worker` / `critic` are scoped
   * grants the server enforces on punch build/verdict writes (config/punchTokenRoleConfig.ts);
   * `read` allows only ops the op registry classifies read (config/readOnlyTokenConfig.ts).
   */
  roles: API_TOKEN_ROLES,
  defaultRole: API_TOKEN_DEFAULT_ROLE,
  /**
   * The owner's principals.role required AT CHECK TIME. A token opens /mcp with full
   * read/write access to every project, which non-admin Command users are deliberately
   * denied (routes/mcp.ts) — so only an admin's token authenticates, and
   * demoting the owner revokes it in effect. Grant-scoped tokens for non-admins are a
   * possible future option (the operator decides). Mirrors the Command backend's requireAdmin.
   */
  requiredOwnerRole: 'admin',
  /**
   * last_used_at is written at most once per this window, per token — an unattended loop
   * polling every few seconds must not turn every request into a row write. Enforced in
   * SQL (a conditional UPDATE), so concurrent requests on several processes cannot
   * double-write inside the window either.
   */
  lastUsedThrottleSeconds: Number(process.env.MANDREL_API_TOKEN_LAST_USED_THROTTLE_SECONDS || 60),
} as const;
