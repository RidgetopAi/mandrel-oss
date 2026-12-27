/**
 * sessionFallbackProjectUow — the personal project a session start creates when no project resolves (step 4 of
 * the session project hierarchy), written as ONE unit of work: the projects INSERT and exactly one
 * `project_create` op_events row naming the new project commit together or not at all (mirrors
 * linkEdgeUow). The unit is strict: an append failure rolls the project back and the call rejects, which the
 * resolver turns into its existing emergency fallback.
 *
 * Who did it comes from the ambient project scope (the connect path runs under `runWithProjectScope` carrying
 * the handshake's CallContext but does not pass it down). With no CallContext in scope the event names nobody
 * (NO_CALL_WHO) — the project is still created and still gets its event.
 */
import { db } from '../config/database.js';
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { insertSessionFallbackProject } from '../repos/projectsRepo.js';
import { currentProjectScope } from './effectiveProjectScope.js';
import { whoFromCall, NO_CALL_WHO } from './callWho.js';
import { PROJECT_CREATE_OP_ID } from './projectCreateGrant.js';

/** The values of the fallback project row: id, name, description, metadata (JSON text), created_at. */
export type SessionFallbackProjectValues = [id: string, name: string, description: string, metadata: string, createdAt: Date];

/** INSERT the fallback project and append its `project_create` event, in one unit. Returns the project id. */
export async function createSessionFallbackProject(values: SessionFallbackProjectValues): Promise<string> {
  const call = currentProjectScope()?.call;
  const who = call ? whoFromCall(call, null) : NO_CALL_WHO;
  const projectId = values[0];
  return runUnitOfWork(
    { opId: PROJECT_CREATE_OP_ID, effect: 'write', mode: 'strict', who },
    async (handle) => {
      await insertSessionFallbackProject(handle, values);
      return {
        result: projectId,
        event: { targetType: 'project' as const, targetId: projectId, projectId, data: { fallback: true } },
      };
    },
    { pool: db },
  );
}
