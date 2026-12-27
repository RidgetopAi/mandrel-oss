/**
 * Project access — the ONE authorization rule: "may THIS principal run THIS op against THIS
 * project?". A pure function over plain values: no database, no environment, no logger. The
 * caller reads the principal and the membership however it likes and passes them in; this
 * file only decides.
 *
 * Roles are matched EXACTLY. '', an absent role, 'superadmin' and 'Admin' are not admin.
 */
import { opEffectOf } from './opEffects.js';

/** Roles that reach every project with no membership row. */
export const PROJECT_ACCESS_ALL_PROJECT_ROLES = Object.freeze(['admin', 'service'] as const);

/** Roles a project membership can carry, weakest first. */
export const PROJECT_MEMBER_ROLES = Object.freeze(['viewer', 'editor', 'manager'] as const);

/** The member role of a membership that does not state one (every grant today is an editor grant). */
export const PROJECT_MEMBER_DEFAULT_ROLE = 'editor' as const;

/** The member role that may only read. */
export const PROJECT_MEMBER_READ_ONLY_ROLE = 'viewer' as const;

/** Ops that only an all-project role may run, whatever the membership. */
export const PROJECT_INSTANCE_ADMIN_OPS = Object.freeze(['project_delete'] as const);

export type ProjectMemberRole = (typeof PROJECT_MEMBER_ROLES)[number];

export interface ProjectPrincipal {
  /** Exact-match role string; anything but an all-project role is an ordinary caller. */
  role?: string | null;
  /** False for a deactivated account. */
  active: boolean;
}

export interface ProjectMembership {
  /** Absent means PROJECT_MEMBER_DEFAULT_ROLE. */
  role?: string | null;
}

export interface AuthorizeInput {
  principal: ProjectPrincipal | null | undefined;
  /** The op name, or null when the caller cannot name one (counts as a write). */
  op: string | null | undefined;
  /** The project reached, or null when the op names none. */
  projectId: string | null | undefined;
  membership: ProjectMembership | null | undefined;
}

export type AuthorizeReason =
  | 'no-principal'
  | 'inactive'
  | 'instance-admin-op'
  | 'no-project'
  | 'all-project-role'
  | 'no-membership'
  | 'unknown-member-role'
  | 'read-only-member'
  | 'member';

export interface AuthorizeDecision {
  allow: boolean;
  reason: AuthorizeReason;
}

/** True when this role reaches every project with no membership row (exact match). */
export const roleReachesEveryProject = (role: string | null | undefined): boolean =>
  typeof role === 'string' && (PROJECT_ACCESS_ALL_PROJECT_ROLES as readonly string[]).includes(role);

const decide = (allow: boolean, reason: AuthorizeReason): AuthorizeDecision => ({ allow, reason });

export function authorize(input: AuthorizeInput): AuthorizeDecision {
  const { principal, op, projectId, membership } = input;
  if (!principal) return decide(false, 'no-principal');
  if (principal.active !== true) return decide(false, 'inactive');
  const reachesAll = roleReachesEveryProject(principal.role);
  if (typeof op === 'string' && (PROJECT_INSTANCE_ADMIN_OPS as readonly string[]).includes(op) && !reachesAll) {
    return decide(false, 'instance-admin-op');
  }
  if (projectId === null || projectId === undefined || projectId === '') return decide(true, 'no-project');
  if (reachesAll) return decide(true, 'all-project-role');
  if (!membership) return decide(false, 'no-membership');
  const memberRole = membership.role ?? PROJECT_MEMBER_DEFAULT_ROLE;
  if (!(PROJECT_MEMBER_ROLES as readonly string[]).includes(memberRole)) return decide(false, 'unknown-member-role');
  if (memberRole === PROJECT_MEMBER_READ_ONLY_ROLE && (typeof op !== 'string' || opEffectOf(op) !== 'read')) {
    return decide(false, 'read-only-member');
  }
  return decide(true, 'member');
}
