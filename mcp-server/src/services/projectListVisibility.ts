/**
 * projectListVisibility — which projects a caller may see in project_list, asked of the contracts
 * authorize rule (op project_list is a read, so a viewer grant is visible). The rule is the only
 * thing that decides; this file reads the principal's grants once and asks it per row.
 *
 * visibleProjectsFor is the filter. projectsForListing is what the route calls: only the granted
 * rows, and a listing whose caller or grants could not be checked is refused (503).
 */
import { authorize, roleReachesEveryProject } from '@mandrel/contracts';
import { AUTHORIZE_PROJECT_LIST_OP } from '../config/authorizeConfig.js';
import { db } from '../config/database.js';
import type { CallContext } from '../identity/callContext.js';
import { readProjectGrantRoles } from '../repos/projectAccessRepo.js';
import { AuthorizeUncheckedError } from './authorizeEnforce.js';

/**
 * The rows the caller may see, in their order. null = nothing to filter (a role that reaches every
 * project, read with no grant query; or a principal that could not be checked, never evaluated).
 * An unknown principal sees no row.
 */
export async function visibleProjectsFor<T extends { id: string }>(
  call: CallContext | undefined,
  rows: readonly T[]
): Promise<T[] | null> {
  const principal = call?.principal;
  if (!principal || principal.status === 'unchecked') return null;
  if (principal.status !== 'resolved') {
    return rows.filter((row) => authorize({ principal: null, op: AUTHORIZE_PROJECT_LIST_OP, projectId: row.id, membership: null }).allow);
  }
  if (roleReachesEveryProject(principal.role)) return null;
  const grants = await readProjectGrantRoles(db, principal.id);
  const subject = { role: principal.role, active: true };
  return rows.filter(
    (row) => authorize({ principal: subject, op: AUTHORIZE_PROJECT_LIST_OP, projectId: row.id, membership: grants.get(row.id) ?? null }).allow
  );
}

/** The rows project_list pages over: only the granted rows; a listing whose grants could not be read is refused (503), never shown whole. */
export async function projectsForListing<T extends { id: string }>(rows: T[], call: CallContext | undefined): Promise<T[]> {
  if (!call || call.principal.status === 'unchecked') throw new AuthorizeUncheckedError(AUTHORIZE_PROJECT_LIST_OP, 'the caller\'s identity could not be checked');
  try {
    return (await visibleProjectsFor(call, rows)) ?? rows;
  } catch (error) {
    throw new AuthorizeUncheckedError(AUTHORIZE_PROJECT_LIST_OP, `the project grants could not be read (${error instanceof Error ? error.name : 'error'})`);
  }
}
