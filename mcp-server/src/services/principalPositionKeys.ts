/**
 * principalPositionKeys — the branch-position key list (W3.2 punch 16). `resolvePositionKeys`
 * in handlers/project.ts is the one choke point; it asks this module for the list after the
 * strict-keying refusal has been decided.
 *
 * A call whose CallContext carries a RESOLVED principal gets the principal-keyed key first. The
 * instance principal (kind 'service') also gets today's key second, so an existing position is found by `readPositionAny` and moved to
 * the principal-keyed key by the next `openPositionAny`. Any other principal gets only its own
 * key and never sees an old-key row. No CallContext, or an unresolved principal: today's key
 * (and no key at all when a transport call also declared no connection or loop).
 */
import { composePositionKey } from '../config/positionKeyConfig.js';
import { PRINCIPAL_KIND_SERVICE } from '../config/callContextConfig.js';
import type { ProjectScopeContext } from './effectiveProjectScope.js';

export function positionKeysFor(connectionId: string | undefined, scope: ProjectScopeContext | undefined): string[] {
  const principal = scope?.call?.principal;
  const resolved = principal?.status === 'resolved' ? principal : undefined;
  // A header-less transport call has no connection part: without a declared loop there is no
  // connection-shaped key at all, only the principal-keyed one. A call with no CallContext
  // is an in-process caller (a job, a test) that never shares a slot with a customer.
  const today = connectionId === undefined && !scope?.loopId?.trim() && scope?.call !== undefined
    ? undefined
    : composePositionKey({ connectionId, actor: scope?.actor, loopId: scope?.loopId });
  if (!resolved) return today === undefined ? [] : [today];
  const keyed = composePositionKey({
    connectionId,
    actor: scope?.actor,
    loopId: scope?.loopId,
    principalId: resolved.id,
  });
  return resolved.kind === PRINCIPAL_KIND_SERVICE && today !== undefined ? [keyed, today] : [keyed];
}
