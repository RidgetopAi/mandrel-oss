/**
 * The process-wide principal resolver the transports share (W3.2 punch 8): the punch-7
 * resolver bound to the live pool, so its credential -> principal cache is shared by every
 * transport. Lazy: nothing touches the pool until the first call is built.
 */
import { db } from '../config/database.js';
import { createPrincipalResolver, repoPrincipalLoader, type PrincipalLoader, type PrincipalResolver } from './resolvePrincipal.js';

let resolver: PrincipalResolver | undefined;

export function getPrincipalResolver(): PrincipalResolver {
  resolver ??= createPrincipalResolver(repoPrincipalLoader(db));
  return resolver;
}

/** The live (uncached) loader the delegation check reads: an inactive user must refuse at once. */
export function getDelegationLoader(): Pick<PrincipalLoader, 'byId'> {
  return repoPrincipalLoader(db);
}
