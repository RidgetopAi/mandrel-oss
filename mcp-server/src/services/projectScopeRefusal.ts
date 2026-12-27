/**
 * projectScopeRefusal — the principal-mode refusal (W3.2 punch 14). Decided once at the
 * routeExecutor seam, right after the unidentified-caller guard and before any state moves.
 *
 * A call is refused when ALL of:
 *   - its op writes (opEffect 'write', G2's exempt ops, project_create and mandrel_feedback) OR its tool declares a
 *     project scope param;
 *   - it names no project (the value G2 reads as hasExplicitProject) and no binding is in force;
 *   - the D3 ladder, for this call, answers source 'none'.
 * Reads with no scope param (project_list, project_current) are never refused: they report that
 * there is no current project.
 *
 * The refusal is an inline envelope: text starting `[PROJECT_SCOPE_UNRESOLVED]`, isError, a 4xx
 * transportStatus, and NO structuredContent. It is built here and registered, so the executor's
 * dual-channel seam can recognise it and leave it as built.
 */
import { logger } from '../utils/logger.js';
import { opEffect } from '../config/opRegistry.js';
import { MandrelClassifiedError } from '../utils/mcpErrorStatus.js';
import type { McpResponse } from '../utils/mcpFormatter.js';
import { recordScopeRefusal } from '../identity/callSummary.js';
import { projectScopeParam } from './projectBinding.js';
import { G2_EXEMPT_OPS } from './callerIdentityGuard.js';
import { boundProjectInForce } from './effectiveProjectScope.js';
import { principalLadderForCall } from './principalScopeLadder.js';

/** The stable machine code, in the prose prefix. */
export const PROJECT_SCOPE_UNRESOLVED_CODE = 'PROJECT_SCOPE_UNRESOLVED';

/** Write ops that consult no ambient project: G2's exemption, the same set. */
const REFUSAL_EXEMPT_OPS: ReadonlySet<string> = G2_EXEMPT_OPS;

export class ProjectScopeUnresolvedError extends MandrelClassifiedError {
  /** 400: the request is missing something the caller can supply; an identical retry is refused identically. */
  constructor(readonly toolName: string) {
    super(
      `[${PROJECT_SCOPE_UNRESOLVED_CODE}] '${toolName}' needs a project and none could be resolved for this ` +
        `caller: no project was named, none is bound, and this principal has no current project, no ` +
        `default project and not exactly one reachable project.\n\n` +
        `💡 Do one of: pass \`projectId\` on the call; bind this client with the ` +
        `\`X-Mandrel-Project\` header; or run \`project_switch\` first.`,
      400
    );
    this.name = 'ProjectScopeUnresolvedError';
  }
}

/** Responses built by this module, recognised by identity (never by their text). */
const refusals = new WeakSet<object>();

/** True for a response `projectScopeRefusal` built: it must keep its inline shape. */
export function isProjectScopeRefusal(resp: unknown): boolean {
  return typeof resp === 'object' && resp !== null && refusals.has(resp);
}

/** The refusal response for this call, or null to proceed. Throws only on a ladder failure. */
export async function projectScopeRefusal(input: {
  toolName: string;
  hasExplicitProject: boolean;
}): Promise<McpResponse | null> {
  if (input.hasExplicitProject) return null;
  const { toolName } = input;
  if (REFUSAL_EXEMPT_OPS.has(toolName)) return null;
  if (opEffect(toolName) !== 'write' && projectScopeParam(toolName) === undefined) return null;
  if (await boundProjectInForce()) return null;

  const answer = await principalLadderForCall();
  if (!answer || answer.source !== 'none') return null;

  recordScopeRefusal();
  logger.warn(`🚫 [project-scope] refused '${toolName}': no project resolved for this principal`);
  const err = new ProjectScopeUnresolvedError(toolName);
  const resp: McpResponse = {
    content: [{ type: 'text', text: err.message }],
    isError: true,
    transportStatus: err.faultStatus,
  };
  refusals.add(resp);
  return resp;
}
