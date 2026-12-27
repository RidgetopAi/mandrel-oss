/**
 * callGates — the gates every op passes BEFORE any handler runs, in order:
 *   1. a delegation header the edge could not honour (identity/resolveDelegation) refuses the call (W3.4);
 *   2. a read-only API token touches nothing that writes (middleware/readOnlyTokenScope).
 *
 * 403 for a header the caller got wrong (another credential kind, not a uuid, unknown or
 * inactive user); 503 when nothing could be checked (the principal lookup failed). The text
 * starts with `[DELEGATION_REFUSED]`. project_create keeps its own code: it is exempt here and
 * refuses through services/projectCreateGrant.ts.
 */
import { DELEGATED_BY_HEADER, DELEGATION_REFUSED_CODE } from '../config/callContextConfig.js';
import type { CallContext, DelegationRefusal } from '../identity/callContext.js';
import { MandrelClassifiedError } from '../utils/mcpErrorStatus.js';
import { assertReadOnlyScope, type CallerTokenRole } from '../middleware/readOnlyTokenScope.js';
import { PROJECT_CREATE_OP_ID } from './projectCreateGrant.js';

export type { CallerTokenRole };

export class DelegationRefusedError extends MandrelClassifiedError {
  readonly code = DELEGATION_REFUSED_CODE;
  constructor(readonly toolName: string, refusal: DelegationRefusal) {
    super(
      `[${DELEGATION_REFUSED_CODE}] ${DELEGATED_BY_HEADER} ${refusal.reason}. Tool '${toolName}' did not run.`,
      refusal.status
    );
    this.name = 'DelegationRefusedError';
  }
}

/** Throws the refusal when the call carries one; project_create answers with its own code instead. */
export function assertDelegationHonoured(toolName: string, call: CallContext | undefined): void {
  const refusal = call?.delegationRefusal;
  if (!refusal || toolName === PROJECT_CREATE_OP_ID) return;
  throw new DelegationRefusedError(toolName, refusal);
}

/** The router's first gates, in order; throws the first refusal (a MandrelClassifiedError). */
export function assertCallGates(
  toolName: string,
  context: { readonly call?: CallContext; readonly tokenRole?: CallerTokenRole } | undefined
): void {
  assertDelegationHonoured(toolName, context?.call);
  assertReadOnlyScope(toolName, context?.tokenRole);
}
