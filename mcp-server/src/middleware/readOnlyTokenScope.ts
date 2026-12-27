/**
 * Read-only token scope: the pure refusal decision and the refusal class.
 *
 * `readOnlyScopeRefusal` is the whole decision: a `read` token plus an op whose registry
 * effect is not `read` yields a refusal; every other caller (no role, worker, critic) and
 * every read op yields null. opEffect fails closed, so an unregistered name is refused.
 */
import { opEffect } from '../config/opRegistry.js';
import { MandrelClassifiedError } from '../utils/mcpErrorStatus.js';
import type { ApiTokenRole } from '../config/apiTokenConfig.js';
import { tokenRoleOf } from './bearerAuth.js';
import {
  READ_ONLY_REFUSAL,
  READ_ONLY_TOKEN_ROLE,
  type CallerTokenRole,
} from '../config/readOnlyTokenConfig.js';

export type { CallerTokenRole };

export class ReadOnlyTokenScopeError extends MandrelClassifiedError {
  /** 403: the caller is authenticated and is refused on policy, not asked to authenticate. */
  constructor(readonly toolName: string) {
    super(
      `[${READ_ONLY_REFUSAL.code}] Tool '${toolName}' is refused: this API token has the ` +
        `'${READ_ONLY_TOKEN_ROLE}' scope, which allows reads only. Reads are allowed; ` +
        `a write needs a token with the 'full' role. A read token picks its project with ` +
        `the X-Mandrel-Project header or a per-call projectId.`,
      READ_ONLY_REFUSAL.status,
    );
    this.name = 'ReadOnlyTokenScopeError';
  }
}

export function readOnlyScopeRefusal(
  toolName: string,
  tokenRole: CallerTokenRole | undefined,
): ReadOnlyTokenScopeError | null {
  if (tokenRole !== READ_ONLY_TOKEN_ROLE) return null;
  return opEffect(toolName) === 'read' ? null : new ReadOnlyTokenScopeError(toolName);
}

/**
 * Sibling carrier for the transports: the punch-scoped role (as `tokenRoleOf`) OR `read`.
 * Kept apart from `tokenRoleOf` so the punch write path, which keys on worker/critic only,
 * never sees a read token as a scoped one.
 */
export function callerTokenRoleOf(req: {
  oauthSubject?: { via?: string; tokenRole?: ApiTokenRole };
}): CallerTokenRole | undefined {
  const s = req.oauthSubject;
  if (s?.via === 'api_token' && s.tokenRole === READ_ONLY_TOKEN_ROLE) return READ_ONLY_TOKEN_ROLE;
  return tokenRoleOf(req);
}

/** Throws the refusal (a MandrelClassifiedError, 403) when `readOnlyScopeRefusal` yields one. */
export function assertReadOnlyScope(toolName: string, tokenRole: CallerTokenRole | undefined): void {
  const refusal = readOnlyScopeRefusal(toolName, tokenRole);
  if (refusal) throw refusal;
}
