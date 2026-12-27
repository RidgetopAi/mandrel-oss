/**
 * principalScopeLadder — the principal read path (W3.2 punch 14). Scope resolution is
 * principal-only: this is the one answer for an unbound call.
 *
 * The answer for an unbound call is the D3 ladder's project for THIS call, from the call's
 * CallContext: `ctx.scope.current` when it is already filled, else `resolveScope` over `dbScopeReaders`
 * and the keys `scopeKeysFor` builds, written into `ctx.scope` through `setCallScope`.
 * This path never reads the RAM slot map, metadata.is_primary, 'aidis-bootstrap' or "most recently updated".
 *
 * A call with NO CallContext (a background job, an in-process caller) is not handled here:
 * `principalLadderForCall` returns null, the caller falls back to its RAM-slot path, and the call is
 * counted with the existing missing-context counter (once per ambient scope).
 *
 * Failure is loud: a ladder exception propagates. Falling back to the RAM slot on error would
 * hand the caller the very answer principal mode exists to stop giving.
 */
import { currentProjectScope, type ProjectScopeContext } from './effectiveProjectScope.js';
import { setCallScope } from '../identity/callContext.js';
import { recordScopeMissingContext, recordScopeUnresolvedPrincipal } from '../identity/callSummary.js';
import { resolveScope, scopeKeysFor, type ScopeReaders, type ScopeResult } from '../identity/resolveScope.js';
import { db } from '../config/database.js';
import { readPrincipalProjectState } from '../repos/principalProjectStateRepo.js';
import { listGrantedProjectIds, listProjectIds, projectExists, readDefaultProjectId } from '../repos/scopeLadderRepo.js';
import { actorProjectKey } from './actorProjectDefaults.js';

const NO_PROJECT: ScopeResult = Object.freeze({ projectId: null, source: 'none' });

/** Ambient scopes already counted as "no CallContext", so one call counts once. */
const countedMissing = new WeakSet<ProjectScopeContext>();

/** The ladder's readers, bound to the process pool. */
export const dbScopeReaders: ScopeReaders = {
  readState: async (principalId, scopeKey) => (await readPrincipalProjectState(db, principalId, scopeKey))?.project_id ?? null,
  projectExists: (id) => projectExists(db, id),
  readDefaultProject: (principalId) => readDefaultProjectId(db, principalId),
  listAllProjectIds: (limit) => listProjectIds(db, limit),
  listGrantedProjectIds: (principalId, limit) => listGrantedProjectIds(db, principalId, limit),
};

/**
 * The ladder's answer for the call in flight, or null when the call carries no CallContext
 * (the caller's RAM-slot path then applies). Never reads the binding: the caller has already handled it.
 */
export async function principalLadderForCall(): Promise<ScopeResult | null> {
  const scope = currentProjectScope();
  const call = scope?.call;
  if (!call) {
    if (!scope) recordScopeMissingContext();
    else if (!countedMissing.has(scope)) {
      countedMissing.add(scope);
      recordScopeMissingContext();
    }
    return null;
  }
  if (call.scope.current) return call.scope.current;

  const principal = call.principal;
  if (principal.status !== 'resolved') {
    recordScopeUnresolvedPrincipal();
    setCallScope(call, NO_PROJECT);
    return call.scope.current ?? NO_PROJECT;
  }
  const keys = scopeKeysFor({
    principalId: principal.id,
    principalHandle: principal.handle,
    handle: actorProjectKey(call.actor),
    connectionKey: call.connectionKey,
  });
  const result = await resolveScope({ principal, ...keys }, dbScopeReaders);
  setCallScope(call, result);
  return call.scope.current ?? result;
}
