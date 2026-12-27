/**
 * principalSwitch — project_switch's persistence and read-back (W3.2 punch 15; on the unit of work since W3.3). Every entry
 * point applies only when the call in flight carries a CallContext: `principalSwitchCall()`
 * returns undefined otherwise and the caller keeps its RAM-slot path.
 *
 *   principalSwitchCall            — the CallContext this punch applies to, or undefined.
 *   persistPrincipalSwitch         — the switch's principal_project_state rows and its ONE op_events
 *                                    row (op_id project_switch, effect scope-switch, target the
 *                                    switched-to project), one strict unit of work. Throws: a failed
 *                                    write or append FAILS the switch (no row survives), and an
 *                                    unresolved principal is refused with [PROJECT_SCOPE_UNRESOLVED]
 *                                    before any unit opens, so a refusal writes no row and no event.
 *   readPrincipalInteractiveProject — the caller's own state rows (connection row, then handle
 *                                    row; the keys the writer and the ladder share), never the RAM slot.
 */
import { db } from '../config/database.js';
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import { currentProjectScope } from './effectiveProjectScope.js';
import type { CallContext } from '../identity/callContext.js';
import { scopeKeysFor } from '../identity/resolveScope.js';
import { MandrelClassifiedError } from '../utils/mcpErrorStatus.js';
import { HANDLE_KEY_KIND } from '../config/scopeResolutionConfig.js';
import { actorProjectKey } from './actorProjectDefaults.js';
import { PROJECT_SCOPE_UNRESOLVED_CODE } from './projectScopeRefusal.js';
import {
  readPrincipalProjectState,
  type PrincipalStateKeyKind,
  upsertPrincipalProjectState,
} from '../repos/principalProjectStateRepo.js';
import { projectExists } from '../repos/scopeLadderRepo.js';

/** project_switch from a caller whose principal cannot own a state row. 400, like punch 14's refusal. */
export class PrincipalSwitchRefusedError extends MandrelClassifiedError {
  constructor(reason: string) {
    super(`[${PROJECT_SCOPE_UNRESOLVED_CODE}] 'project_switch' refused: ${reason}`, 400);
    this.name = 'PrincipalSwitchRefusedError';
  }
}

/** The CallContext of the call in flight when the principal write/read path applies (it has one), else undefined. */
export function principalSwitchCall(): CallContext | undefined {
  return currentProjectScope()?.call;
}

function keysOf(call: CallContext, principal: { id: string; handle: string }) {
  return scopeKeysFor({
    principalId: principal.id,
    principalHandle: principal.handle,
    handle: actorProjectKey(call.actor),
    connectionKey: call.connectionKey,
  });
}

/** The op_events op id of a switch. */
export const PROJECT_SWITCH_OP_ID = 'project_switch';

/**
 * Write the switch's connection row and handle row, and the op_events row, as one strict unit of work.
 * `connectionId` scopes the session lookup (it runs BEFORE the unit opens: it may touch the pool).
 * The event's data names the KINDS of key written, never a key.
 */
export async function persistPrincipalSwitch(call: CallContext, projectId: string, connectionId?: string): Promise<void> {
  const principal = call.principal;
  if (principal.status !== 'resolved') {
    throw new PrincipalSwitchRefusedError(`the caller's principal is ${principal.status} (${principal.reason}), so the switch has no principal to persist under.`);
  }
  const keys = keysOf(call, principal);
  const rows: Array<{ scopeKey: string; keyKind: PrincipalStateKeyKind }> = [];
  if (keys.connectionScopeKey && call.connectionKind) rows.push({ scopeKey: keys.connectionScopeKey, keyKind: call.connectionKind });
  if (keys.handleScopeKey) rows.push({ scopeKey: keys.handleScopeKey, keyKind: HANDLE_KEY_KIND });
  if (rows.length === 0) {
    throw new PrincipalSwitchRefusedError('the call names no connection and no actor handle, so there is no key to persist the switch under.');
  }
  const { SessionTracker } = await import('./session/SessionTracker.js');
  const sessionId = await SessionTracker.getActiveSession(connectionId, { actor: call.actor });
  await runUnitOfWork(
    { opId: PROJECT_SWITCH_OP_ID, effect: 'scope-switch', mode: 'strict', who: whoFromCall(call, sessionId) },
    async (handle) => {
      for (const row of rows) await upsertPrincipalProjectState(handle, { principalId: principal.id, ...row, projectId });
      return {
        result: undefined,
        event: { targetType: 'project', targetId: projectId, projectId, data: { key_kinds: rows.map((r) => r.keyKind).join(',') } },
      };
    },
  );
}

/** The project the caller's own state rows hold (connection row, then handle row), or null. */
export async function readPrincipalInteractiveProject(call: CallContext): Promise<string | null> {
  const principal = call.principal;
  if (principal.status !== 'resolved') return null;
  const keys = keysOf(call, principal);
  for (const scopeKey of [keys.connectionScopeKey, keys.handleScopeKey]) {
    if (!scopeKey) continue;
    const id = (await readPrincipalProjectState(db, principal.id, scopeKey))?.project_id;
    if (id && (await projectExists(db, id))) return id;
  }
  return null;
}
