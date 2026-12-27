/**
 * TEST HELPER — switch a connection to the project the TEST chose, deterministically, through
 * the public project_switch tool, as a principal (see principalCtx.ts). The principal's state rows
 * are what every later call on the connection resolves through.
 */

import { expect } from 'vitest';
import { routeExecutor } from '../../routes/index.js';
import { projectHandler } from '../../handlers/project.js';
import { ensureTestPrincipal, inCtxScope, principalCtx } from './principalCtx.js';

/** The message a RED must carry, so the next person is not sent hunting a product bug. */
export const AMBIENT_INHERITANCE_DIAGNOSIS =
  'the connection→project switch did not hold, so the call resolved no project (or another one) ' +
  'instead of the one the test chose. Fixture defect, NOT a defect in the tool under test.';

/**
 * Switch `connectionId` to `project` (name OR uuid), as the principal `principalCtx(connectionId)`
 * carries, and PROVE the switch landed. Pass `principalCtx(connectionId)` as the context of every
 * later call on this connection.
 *
 * The read-back is the load-bearing half: without it a silently-failed switch degrades into a
 * project the test did not choose, and the eventual failure names the wrong subject.
 */
export async function bindConnectionToProject(connectionId: string, project: string, actor?: string): Promise<void> {
  await ensureTestPrincipal();
  const ctx = principalCtx(connectionId, actor);
  const resp = await routeExecutor('project_switch', { project }, ctx);
  expect(resp.isError, `project_switch failed for connection '${connectionId}' → ${project}`).not.toBe(
    true,
  );

  const wanted = await projectHandler.getProject(project);
  expect(wanted, `project '${project}' does not exist — fixture setup ran out of order`).toBeTruthy();

  const landed = await inCtxScope(ctx, () => projectHandler.getInteractiveProjectId());
  expect(
    landed,
    `connection '${connectionId}' resolves to ${landed ?? '<nothing>'}, not ` +
      `${wanted!.id} (${wanted!.name}) — ` + AMBIENT_INHERITANCE_DIAGNOSIS,
  ).toBe(wanted!.id);
}
