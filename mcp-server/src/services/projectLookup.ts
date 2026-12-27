/**
 * Project lookups and the position-key choke point, below the handler layer.
 *
 * handlers/project.ts delegates every method here; the services and utils that need "which
 * project is this call scoped to" or "which key does this branch position live under" import
 * THIS module, never the handler (the layering gate forbids a service importing a handler).
 *
 * The effective-scope accessors keep their `getCurrentProject*` names on the handler, where
 * projectScopeChokePoint.contract.test.ts accounts for them; the implementations live here
 * under names that do not carry those tokens.
 */

import { db } from '../config/database.js';
import { readProjectRow, readProjectRowWithContextCount } from '../repos/projectLookupRepo.js';
import { logger } from '../utils/logger.js';
import { isValidUuid } from '../utils/uuid.js';
import { ActiveSessionStore } from './session/state/ActiveSessionStore.js';
import { anchorStrictSessionKeyingEnabled } from '../config/reliableThreadingConfig.js';
import { boundProjectInForce, currentProjectScope } from './effectiveProjectScope.js';
import { positionKeysFor } from './principalPositionKeys.js';
import { principalLadderForCall } from './principalScopeLadder.js';
import type { ProjectLookupRow } from '../repos/projectLookupRepo.js';
import type { ProjectInfo } from '../types/project.js';

export type PositionKeying = { keys: string[]; refusal?: undefined } | { keys?: undefined; refusal: string };

/** Row → ProjectInfo, shared by the counting and count-free lookups. */
function mapProjectRow(row: ProjectLookupRow, currentProjectId: string | null | undefined, contextCount?: number): ProjectInfo {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    gitRepoUrl: row.git_repo_url,
    rootDirectory: row.root_directory,
    metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
    ...(contextCount !== undefined ? { contextCount } : {}),
    isActive: currentProjectId === row.id
  };
}

/**
 * The project id THIS call's reads and writes are scoped to: a client binding wins outright,
 * otherwise the principal ladder's answer; null for a call with no CallContext.
 */
export async function effectiveProjectId(): Promise<string | null> {
  const bound = await boundProjectInForce();
  if (bound) return bound.id;
  // The ladder's answer for the call; null for a call with no CallContext (counted by missingContext).
  const ladder = await principalLadderForCall();
  return ladder ? ladder.projectId : null;
}

/**
 * The name/id → record lookup that most callers need. It reads ONLY the projects row — no
 * statement over `contexts` — so it is a primary-key / unique-name index lookup instead of a
 * full scan. `contextCount` is left UNDEFINED ("not measured"), never a fabricated 0.
 */
export async function resolveProject(identifier: string): Promise<ProjectInfo | null> {
  const field = isValidUuid(identifier) ? 'id' : 'name';
  const row = await readProjectRow(db, field, identifier);
  if (!row) {
    return null;
  }
  // `isActive` reports "is this where my writes land" for the caller's session, same as getProject.
  return mapProjectRow(row, await effectiveProjectId());
}

/**
 * Project details by ID or name, INCLUDING the context count (archived contexts excluded
 * unless `includeArchived`). Use only where the count is displayed.
 */
export async function getProject(identifier: string, includeArchived: boolean = false): Promise<ProjectInfo | null> {
  logger.info(`🔍 Getting project: "${identifier}"`);

  try {
    const field = isValidUuid(identifier) ? 'id' : 'name';
    const row = await readProjectRowWithContextCount(db, field, identifier, includeArchived);
    if (!row) {
      return null;
    }
    // `isActive` reports "is this where my writes land", which under a binding is the bound project.
    const currentProjectId = await effectiveProjectId();

    const project = mapProjectRow(row, currentProjectId, parseInt(String(row.context_count || '0')));

    logger.info(`✅ Found project: ${project.name} (${project.contextCount} contexts)`);
    return project;

  } catch (error) {
    logger.error('❌ Failed to get project', error as Error);
    throw new Error(`Failed to get project: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/** Count-free record of the effective project, or null when the call is scoped to none. */
export async function effectiveProjectRecord(): Promise<ProjectInfo | null> {
  const projectId = await effectiveProjectId();
  if (!projectId) {
    return null;
  }
  return await resolveProject(projectId);
}

/**
 * The strict-keying refusal for a connection, or null when position keying may proceed. Under
 * ANCHOR_STRICT_SESSION_KEYING (default OFF) a caller with no resolved DB session gets no
 * position: the only fallback is a connection id, which a header-less caller does not have.
 */
function strictKeyRefusal(connectionId: string | undefined): string | null {
  if (connectionId !== undefined && ActiveSessionStore.get(connectionId)) return null;
  if (!anchorStrictSessionKeyingEnabled()) return null;
  return (
    `strict anchor keying: no session identity resolved for connection ` +
    `'${connectionId ?? 'none (header-less caller)'}' — anchor not read (no shared-fallback key)`
  );
}

/**
 * The key candidates for the branch POSITION — THE ONE CHOKE POINT every session-scoped
 * position operation (branch_open / branch_current / branch_close and the write-path
 * position read) resolves its key through.
 *
 * A position belongs to a LOOP, never to the resolved DB session (shared actor-wide in actor
 * mode). The ladder that separates loops is config/positionKeyConfig.ts; the declared loop
 * id, the actor and the call's principal ride the ambient scope, and
 * services/principalPositionKeys.ts composes the list. A header-less caller has no connection
 * id: it is keyed by its resolved principal, and with neither a principal nor a loop id it
 * gets a refusal rather than a shared key.
 */
export function resolvePositionKeys(connectionId: string | undefined): PositionKeying {
  const refusal = strictKeyRefusal(connectionId);
  if (refusal !== null) return { refusal };
  const keys = positionKeysFor(connectionId, currentProjectScope());
  if (keys.length === 0) {
    return { refusal: 'no position key: this call declared no connection and carries no resolved principal' };
  }
  return { keys };
}
