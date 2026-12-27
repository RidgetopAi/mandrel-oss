/**
 * resolveDelegation — the edge's decision on X-Mandrel-Delegated-By, made ONCE per call
 * (W3.4, identity-design 3.2 / 3.5).
 *
 * A call on the STATIC credential whose header names a live principals row acts AS that user,
 * delegated by the instance principal. Every other presentation of the header is REFUSED, never
 * ignored: another credential kind, a value that is not a uuid, an unknown or inactive id, the
 * instance principal itself (403), and a lookup that fails or an instance principal that did not
 * resolve (503: nothing was checked, so nothing runs). The refusal rides on the CallContext; the
 * router turns it into the answer before any handler runs.
 *
 * Pure but for the injected loader: no env, nothing from routes/.
 */
import {
  DELEGATION_CREDENTIAL_KIND,
  DELEGATION_REFUSALS,
  type CredentialKind,
  type DelegationRefusalKey,
} from '../config/callContextConfig.js';
import { isValidUuid } from '../utils/uuid.js';
import type { DelegationOutcome } from './callContext.js';
import { toPrincipal, type Principal, type PrincipalLoader } from './resolvePrincipal.js';

const refuse = (key: DelegationRefusalKey): DelegationOutcome => ({
  kind: 'refused',
  refusal: { key, status: DELEGATION_REFUSALS[key].status, reason: DELEGATION_REFUSALS[key].reason },
});

/**
 * @param presented the raw header value (undefined = none presented: nothing to decide)
 * @param instance the principal the credential itself resolved to (the instance, for static)
 */
export async function resolveDelegation(
  presented: string | undefined,
  credentialKind: CredentialKind,
  instance: Principal,
  loader: Pick<PrincipalLoader, 'byId'>
): Promise<DelegationOutcome | undefined> {
  const id = presented?.trim();
  if (id === undefined || id === '') return undefined;
  if (credentialKind !== DELEGATION_CREDENTIAL_KIND) return refuse('credentialKind');
  if (instance.status !== 'resolved') return refuse('noInstance');
  if (!isValidUuid(id)) return refuse('notUuid');
  let principal: Principal;
  try {
    principal = toPrincipal(await loader.byId(id), 'delegate-not-found');
  } catch {
    return refuse('lookupFailed');
  }
  if (principal.status !== 'resolved') return refuse('notLive');
  if (principal.kind === 'service') return refuse('isInstance');
  return { kind: 'honoured', principal, by: { id: instance.id } };
}
