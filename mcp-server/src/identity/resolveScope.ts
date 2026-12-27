/**
 * resolveScope — the D3 scope ladder (W3.2 punch 11, identity-design 4.4), PURE over injected
 * readers: no database, no env, no ambient state. The caller computes it from
 * `dbScopeReaders` (services/principalScopeLadder.ts).
 *
 * RUNGS, first hit wins (the `source` of the result names the rung):
 *   1 explicit           — the call's own project argument.
 *   2 binding            — X-Mandrel-Project, else MANDREL_PROJECT_ID (already resolved to a
 *                          project id by boundProjectInForce; this module does not re-read it).
 *   3 connection         — principal_project_state for (principal, `<handle>|<connection>`).
 *   3 handle             — principal_project_state for (principal, `<handle>`).
 *   4 principal-default  — the principal's own default_project_id.
 *   5 only-project       — the single project the principal can reach.
 *   else { projectId: null, source: 'none' }.
 *
 * A rung that names a project which no longer exists is skipped (falls through). The input type
 * has NO field for metadata.is_primary, the 'aidis-bootstrap' name, the RAM slot or "most
 * recently updated": those are the legacy fallback's inputs, and the ladder must not have them.
 *
 * 'CAN REACH' (an ASSUMPTION until authorize lands in M5/M6): role admin or service reaches
 * every project; any other role reaches its project_members grants.
 */
import { ONLY_PROJECT_PROBE_LIMIT } from '../config/scopeResolutionConfig.js';
import { CONNECTION_KEY_DELIMITER } from '../config/callContextConfig.js';
import { roleReachesEveryProject } from '@mandrel/contracts';

export const SCOPE_SOURCES = [
  'explicit',
  'binding',
  'connection',
  'handle',
  'principal-default',
  'only-project',
  'none',
] as const;
export type ScopeSource = (typeof SCOPE_SOURCES)[number];

export interface ScopeResult {
  readonly projectId: string | null;
  readonly source: ScopeSource;
}

/** The lookups the ladder needs. Every one is injected; the ladder reads nothing else. */
export interface ScopeReaders {
  /** The project id of the principal_project_state row (principalId, scopeKey), or null. */
  readState(principalId: string, scopeKey: string): Promise<string | null>;
  projectExists(projectId: string): Promise<boolean>;
  /** principals.default_project_id for the principal, or null. */
  readDefaultProject(principalId: string): Promise<string | null>;
  /** Up to `limit` project ids of ALL projects. */
  listAllProjectIds(limit: number): Promise<string[]>;
  /** Up to `limit` project ids the principal holds a project_members grant on. */
  listGrantedProjectIds(principalId: string, limit: number): Promise<string[]>;
}

export interface ScopeInput {
  /** Rung 1: the call's explicit project id. */
  readonly explicit?: string | null;
  /** Rung 2: the binding in force, already resolved to a project id. */
  readonly binding?: string | null;
  readonly principal: { readonly id: string; readonly role: string };
  /** `<handle>|<connection>`; null when the call has no connection id. */
  readonly connectionScopeKey: string | null;
  /** `<handle>`; null when the caller has no handle. */
  readonly handleScopeKey: string | null;
}

/**
 * The two principal_project_state keys for a call. ONE definition shared by the writer
 * (persistPrincipalSwitch) and the ladder, so the key a switch writes is the key the
 * ladder reads. An anonymous caller has no handle, so its connection key is prefixed with the
 * principal's own handle instead.
 */
export function scopeKeysFor(args: {
  principalId: string;
  principalHandle: string;
  /** actorProjectKey(call.actor): null for an anonymous/blank actor. */
  handle: string | null;
  /** call.connectionKey, `<principal id>|<connection part>`, or null. */
  connectionKey: string | null;
}): { connectionScopeKey: string | null; handleScopeKey: string | null } {
  const { principalId, principalHandle, handle, connectionKey } = args;
  const connectionScopeKey = connectionKey
    ? `${handle ?? principalHandle}${CONNECTION_KEY_DELIMITER}${connectionKey.slice(principalId.length + CONNECTION_KEY_DELIMITER.length)}`
    : null;
  return { connectionScopeKey, handleScopeKey: handle };
}

async function live(readers: ScopeReaders, id: string | null | undefined): Promise<string | null> {
  return id && (await readers.projectExists(id)) ? id : null;
}

export async function resolveScope(input: ScopeInput, readers: ScopeReaders): Promise<ScopeResult> {
  const { principal } = input;

  if (input.explicit) return { projectId: input.explicit, source: 'explicit' };
  if (input.binding) return { projectId: input.binding, source: 'binding' };

  if (input.connectionScopeKey) {
    const id = await live(readers, await readers.readState(principal.id, input.connectionScopeKey));
    if (id) return { projectId: id, source: 'connection' };
  }
  if (input.handleScopeKey) {
    const id = await live(readers, await readers.readState(principal.id, input.handleScopeKey));
    if (id) return { projectId: id, source: 'handle' };
  }

  const def = await live(readers, await readers.readDefaultProject(principal.id));
  if (def) return { projectId: def, source: 'principal-default' };

  const reachable = roleReachesEveryProject(principal.role)
    ? await readers.listAllProjectIds(ONLY_PROJECT_PROBE_LIMIT)
    : await readers.listGrantedProjectIds(principal.id, ONLY_PROJECT_PROBE_LIMIT);
  if (reachable.length === 1) return { projectId: reachable[0], source: 'only-project' };

  return { projectId: null, source: 'none' };
}
