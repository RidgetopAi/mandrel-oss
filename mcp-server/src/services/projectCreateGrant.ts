/**
 * projectCreateGrant — who a new project's creator grant goes to, and the one transaction
 * that writes the project and that grant together.
 *
 * GRANTEE (derived from the call, never a tool parameter)
 *   1. the call's own resolved principal, unless it is the `service` instance principal. For a
 *      delegated call (X-Mandrel-Delegated-By on the static credential) the edge has already made
 *      the delegated user the call's principal, so this IS the delegated user;
 *   2. else nobody (static with no header, stdio, in-process callers): the project is created
 *      with no grant.
 *
 * A delegation header that cannot be honoured is REFUSED before any insert, never silently
 * ignored, with this op's own code (`[PROJECT_CREATE_DELEGATION_REFUSED]`): 403 when presented
 * with any other credential kind, or naming an id that is not a uuid, not
 * found or inactive; 503 when the lookup could not be made.
 *
 * EVENT: every successful create writes its `project_create` op event in the same strict unit as
 * the project and its grant, on every path (grantee or none); when the event cannot be written
 * nothing is created.
 *
 * Takes a CallContext, not a RouteContext: identity/ sits below the request layers.
 */
import { PROJECT_CREATE_DELEGATION_REFUSED_CODE } from '../config/callContextConfig.js';
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import type { CallContext } from '../identity/callContext.js';
import { insertCreatorGrant, insertProject, type ProjectInsertValues } from '../repos/projectCreateRepo.js';
import { MandrelClassifiedError, type HttpErrorStatus } from '../utils/mcpErrorStatus.js';
import { whoFromCall, NO_CALL_WHO } from './callWho.js';

/** The op id the project-create unit of work records. */
export const PROJECT_CREATE_OP_ID = 'project_create';

export class ProjectCreateDelegationRefusedError extends MandrelClassifiedError {
  readonly code = PROJECT_CREATE_DELEGATION_REFUSED_CODE;
  constructor(reason: string, status: HttpErrorStatus = 403) {
    super(`[${PROJECT_CREATE_DELEGATION_REFUSED_CODE}] ${reason} Nothing was created.`, status);
    this.name = 'ProjectCreateDelegationRefusedError';
  }
}

export interface ProjectCreateGrantee {
  /** principals.id the creator grant goes to; null = no grant. */
  readonly granteeId: string | null;
}

/** Decide the grantee, or refuse. Reads nothing: the edge already resolved the delegation. */
export async function resolveProjectCreateGrantee(call: CallContext | undefined): Promise<ProjectCreateGrantee> {
  const refusal = call?.delegationRefusal;
  if (refusal) {
    throw new ProjectCreateDelegationRefusedError(`X-Mandrel-Delegated-By ${refusal.reason}.`, refusal.status);
  }
  if (call && call.principal.status === 'resolved' && call.principal.kind !== 'service') {
    return { granteeId: call.principal.id };
  }
  return { granteeId: null };
}

/**
 * Create the project, its creator grant when there is a grantee, and the one `project_create`
 * op_events row in ONE strict unit of work: a failed grant or a failed append rolls the project
 * back and the call rejects. The event is written on every path, with or without a grantee, and
 * with or without a call (a call-less caller's event names nobody).
 */
export async function createProjectWithCreatorGrant(
  call: CallContext | undefined,
  grantee: ProjectCreateGrantee,
  values: ProjectInsertValues
): Promise<Record<string, any>> {
  const granteeId = grantee.granteeId;
  return runUnitOfWork(
    {
      opId: PROJECT_CREATE_OP_ID,
      effect: 'write',
      mode: 'strict',
      who: call ? whoFromCall(call, null) : NO_CALL_WHO,
    },
    async (handle) => {
      const row = await insertProject(handle, values);
      if (granteeId !== null) await insertCreatorGrant(handle, granteeId, row.id);
      return {
        result: row,
        event: { targetType: 'project', targetId: row.id, projectId: row.id, data: { granted: granteeId !== null } },
      };
    }
  );
}
