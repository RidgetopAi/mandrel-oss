/**
 * authorizeEnforce — asks the contracts `authorize` function, over the scope project and every project
 * the call reaches, and ACTS on the answer, always: a denied call does not run and answers 403
 * [PROJECT_ACCESS_DENIED]; a call whose access could not be checked (no CallContext, an unchecked
 * principal, a membership or record-project read that threw) answers 503 [PROJECT_ACCESS_UNCHECKED],
 * never 403 and never 200. Nothing in the environment turns this off.
 *
 * Inputs, per call: the principal from the CallContext (unknown = no principal; unchecked =
 * could-not-check, never a deny); the op = the tool; the project = the binding's project, else — for
 * an op that writes or declares a project scope param — the ladder's answer, read only when the role
 * does not reach every project; then, when that allows, each project the call reaches by naming a target
 * project or a record by full UUID (authorizeRecordTargets); the membership = a project_members read,
 * skipped when the role reaches every project. The allow/deny answer comes only from `authorize` in
 * @mandrel/contracts.
 *
 * The errors are MandrelClassifiedError, so formatMcpError stamps transportStatus and the flat
 * route and the REST decisions route answer the HTTP status.
 */
import { authorize, roleReachesEveryProject, type AuthorizeDecision, type AuthorizeReason, type ProjectMembership } from '@mandrel/contracts';
import {
  AUTHORIZE_DENIED_LOG_MESSAGE,
  AUTHORIZE_COULD_NOT_CHECK_LOG_MESSAGE,
  AUTHORIZE_LOG_DEDUPE_MAX_KEYS,
  AUTHORIZE_LOG_DEDUPE_WINDOW_MS,
  PROJECT_ACCESS_DENIED_CODE,
  PROJECT_ACCESS_UNCHECKED_CODE,
} from '../config/authorizeConfig.js';
import { db } from '../config/database.js';
import { opEffect } from '../config/opRegistry.js';
import type { CallContext } from '../identity/callContext.js';
import { recordAuthorizeAllow, recordAuthorizeCouldNotCheck, recordAuthorizeWouldDeny } from '../identity/callSummary.js';
import { readProjectMembership } from '../repos/projectAccessRepo.js';
import { MandrelClassifiedError } from '../utils/mcpErrorStatus.js';
import { logger } from '../utils/logger.js';
import { opCall } from './callerOpCall.js';
import { principalLadderForCall } from './principalScopeLadder.js';
import { projectsReachedByCall } from './authorizeRecordTargets.js';
import { projectScopeParam, type ProjectBindingResolution } from './projectBinding.js';

const REASON_WORDS: Readonly<Record<AuthorizeReason, string>> = {
  'no-principal': 'no principal could be identified for this call',
  inactive: 'the principal is deactivated',
  'instance-admin-op': 'only an instance admin may run this op',
  'no-project': 'no project is named',
  'all-project-role': 'the role reaches every project',
  'no-membership': 'the principal holds no grant on this project',
  'unknown-member-role': 'the principal\'s grant on this project carries an unrecognised role',
  'read-only-member': 'the principal is a read-only member of this project and this op is not a read',
  member: 'the principal is a member of this project',
};

/** 403: authorize denied this call; nothing ran. */
export class ProjectAccessDeniedError extends MandrelClassifiedError {
  constructor(readonly toolName: string, readonly projectId: string | null, readonly reason: AuthorizeReason) {
    super(
      `[${PROJECT_ACCESS_DENIED_CODE}] '${opCall(toolName)}' was not run: ` +
        `${projectId ? `project ${projectId}` : 'this call'} — ${REASON_WORDS[reason]} (${reason}).\n\n` +
        `💡 See the projects you hold a grant for with ${opCall('project_list')}.`,
      403
    );
    this.name = 'ProjectAccessDeniedError';
  }
}

/** 503: access could not be checked; nothing ran, and the same call may succeed once the check can be made. */
export class AuthorizeUncheckedError extends MandrelClassifiedError {
  constructor(readonly toolName: string, readonly why: string) {
    super(
      `[${PROJECT_ACCESS_UNCHECKED_CODE}] '${opCall(toolName)}' was not run: this caller's project access ` +
        `could not be checked (${why}). Nothing was changed; retry the call.`,
      503
    );
    this.name = 'AuthorizeUncheckedError';
  }
}

/** key -> time the line was last written. */
const lastWritten = new Map<string, number>();

/** True when a line for this key may be written now; records the write. */
export function dueToLog(key: string, now: number): boolean {
  const last = lastWritten.get(key);
  if (last !== undefined && now - last < AUTHORIZE_LOG_DEDUPE_WINDOW_MS) return false;
  if (lastWritten.size >= AUTHORIZE_LOG_DEDUPE_MAX_KEYS) {
    for (const [k, t] of lastWritten) if (now - t >= AUTHORIZE_LOG_DEDUPE_WINDOW_MS) lastWritten.delete(k);
    while (lastWritten.size >= AUTHORIZE_LOG_DEDUPE_MAX_KEYS) {
      const oldest = lastWritten.keys().next();
      if (oldest.done) break;
      lastWritten.delete(oldest.value);
    }
  }
  lastWritten.delete(key); // re-insert so insertion order tracks recency
  lastWritten.set(key, now);
  return true;
}

/** Forget the dedupe state (tests). */
export function resetAuthorizeLogDedupe(): void {
  lastWritten.clear();
}

export interface Verdict {
  decision: AuthorizeDecision;
  projectId: string | null;
  scopeSource: string;
}

export async function evaluate(
  call: CallContext,
  toolName: string,
  binding: ProjectBindingResolution,
  args: Record<string, unknown> | undefined
): Promise<Verdict> {
  const principal = call.principal;
  if (principal.status !== 'resolved') {
    const projectId = binding.projectId ?? null;
    return { decision: authorize({ principal: null, op: toolName, projectId, membership: null }), projectId, scopeSource: binding.projectId ? binding.source : 'none' };
  }
  const subject = { role: principal.role, active: true };
  if (roleReachesEveryProject(principal.role)) {
    const projectId = binding.projectId ?? null;
    return { decision: authorize({ principal: subject, op: toolName, projectId, membership: null }), projectId, scopeSource: binding.projectId ? binding.source : 'none' };
  }
  let projectId: string | null = binding.projectId ?? null;
  let scopeSource: string = binding.projectId ? binding.source : 'none';
  if (!binding.projectId && (opEffect(toolName) === 'write' || projectScopeParam(toolName) !== undefined)) {
    const ladder = await principalLadderForCall();
    if (ladder) {
      projectId = ladder.projectId;
      scopeSource = ladder.source;
    }
  }
  let membership: ProjectMembership | null = null;
  if (projectId) membership = await readProjectMembership(db, principal.id, projectId);
  const scopeVerdict: Verdict = { decision: authorize({ principal: subject, op: toolName, projectId, membership }), projectId, scopeSource };
  if (!scopeVerdict.decision.allow) return scopeVerdict;
  // The scope allowed. A named target project, or the project of a record named by full UUID, is a project
  // the call reaches too: the first of those that denies is the verdict. The scope project is not asked twice.
  const asked = new Set<string>(projectId ? [projectId] : []);
  for (const reached of await projectsReachedByCall(toolName, args)) {
    if (asked.has(reached.projectId)) continue;
    asked.add(reached.projectId);
    const reachedMembership = await readProjectMembership(db, principal.id, reached.projectId);
    const decision = authorize({ principal: subject, op: toolName, projectId: reached.projectId, membership: reachedMembership });
    if (!decision.allow) return { decision, projectId: reached.projectId, scopeSource: reached.scopeSource };
  }
  return scopeVerdict;
}

/**
 * Throws ProjectAccessDeniedError or AuthorizeUncheckedError, so the call is not run; resolves when
 * the call may run.
 */
export async function authorizeCall(input: {
  toolName: string;
  binding: ProjectBindingResolution;
  call: CallContext | undefined;
  args?: Record<string, unknown>;
}): Promise<void> {
  const { toolName, binding, call, args } = input;
  const principalLabel = !call ? 'none-built' : call.principal.status === 'resolved' ? call.principal.id : call.principal.status;
  const unchecked = (why: string, errorName: string): AuthorizeUncheckedError => {
    recordAuthorizeCouldNotCheck();
    if (dueToLog(['cnc', principalLabel, toolName, errorName].join('|'), Date.now())) {
      logger.warn(AUTHORIZE_COULD_NOT_CHECK_LOG_MESSAGE, { metadata: { principal: principalLabel, op: toolName, error: errorName, enforced: true } });
    }
    return new AuthorizeUncheckedError(toolName, why);
  };
  if (!call) throw unchecked('no call context was built', 'no-call-context');
  if (call.principal.status === 'unchecked') throw unchecked('the principal could not be resolved', 'principal-unchecked');
  let verdict: Awaited<ReturnType<typeof evaluate>>;
  try {
    verdict = await evaluate(call, toolName, binding, args);
  } catch (error) {
    const name = error instanceof Error ? error.name : 'error';
    throw unchecked(`a membership or record read failed (${name})`, name);
  }
  if (verdict.decision.allow) {
    recordAuthorizeAllow();
    return;
  }
  recordAuthorizeWouldDeny();
  if (dueToLog([principalLabel, toolName, verdict.projectId ?? '', verdict.decision.reason, 'enforced'].join('|'), Date.now())) {
    logger.warn(AUTHORIZE_DENIED_LOG_MESSAGE, {
      metadata: { principal: principalLabel, op: toolName, projectId: verdict.projectId, scopeSource: verdict.scopeSource, reason: verdict.decision.reason },
    });
  }
  throw new ProjectAccessDeniedError(toolName, verdict.projectId, verdict.decision.reason);
}
