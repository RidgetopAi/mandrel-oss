/**
 * AIDIS Project Management Handler
 * 
 * This handles all project management operations:
 * - Creating and managing projects
 * - Session state (current active project)
 * - Project switching for AI agents
 * - Project discovery and listing
 * 
 * This enables AI agents to seamlessly work across multiple projects!
 */

import { db } from '../config/database.js';
import { listProjectRows, readProjectIdByName, updateProjectById, updateSessionProject } from '../repos/projectsRepo.js';
import { logger } from '../utils/logger.js'; import { opCall } from '../services/callerOpCall.js';
import { createProjectWithCreatorGrant, resolveProjectCreateGrantee } from '../services/projectCreateGrant.js';
import type { CallContext } from '../identity/callContext.js';
import { ActiveSessionStore } from '../services/session/state/ActiveSessionStore.js';
import { SessionRepo } from '../services/session/infra/db/index.js';
import { recordConnectionProjectSwitch } from '../services/connectionProjectSwitch.js';
import {
  effectiveProjectId,
  effectiveProjectRecord,
  getProject as lookupProject,
  resolveProject as resolveProjectRecord,
  resolvePositionKeys as resolvePositionKeysFor,
  type PositionKeying,
} from '../services/projectLookup.js';
import { registerProjectSwitchPort } from '../services/projectSwitchPort.js';
import { runProjectDelete, type ProjectDeleteCall } from '../services/projectDeleteUow.js';
import { runProjectUpdate } from '../services/projectUpdateUow.js';
import { PrincipalSwitchRefusedError, persistPrincipalSwitch, principalSwitchCall, readPrincipalInteractiveProject } from '../services/principalSwitch.js';
import {
  countProjectChildren,
  isProjectEmpty,
  describeProjectChildCounts,
} from '../services/projectCascade.js';
// Re-export types from shared types file (to avoid circular dependency with projectSwitchValidator)
export type { ProjectInfo, CreateProjectRequest, SessionState } from '../types/project.js';
// Import for internal use
import type { ProjectInfo, CreateProjectRequest, ProjectChildCounts, DeleteProjectResult } from '../types/project.js';

/** The machine code for a strict-keying anchor refusal (mirrors CALLER_IDENTITY_ERROR_CODES). */
export const ANCHOR_SESSION_KEY_ERROR_CODE = 'ANCHOR_NO_SESSION_IDENTITY';

/**
 * STRICT KEYING refusal (config ANCHOR_STRICT_SESSION_KEYING): thrown by branch_open /
 * branch_close when the connection has NO resolved DB session. The message is PREFIXED with
 * the machine code and carries its own 💡 remedy (the remedy is identity, not a parameter, so
 * formatMcpError's generic hint must not be appended).
 */
export class AnchorSessionKeyError extends Error {
  readonly code = ANCHOR_SESSION_KEY_ERROR_CODE;
  constructor(operation: string, sessionId: string | undefined) {
    super(
      `[${ANCHOR_SESSION_KEY_ERROR_CODE}] ${operation}: no session identity is resolved for ` +
        `this connection ('${sessionId ?? 'none (header-less caller)'}'), and strict anchor keying is enabled — so there is ` +
        `no per-session key to anchor to, only a SHARED fallback that every other ` +
        `unidentified caller reads and writes too. Refusing: no session identity → no anchor.` +
        `\n\n💡 Identify this connection (send a stable \`X-Connection-ID\` header) and run a ` +
        `session-creating operation (e.g. ${opCall('context_store')}) so a session is bound to it, or ` +
        `disable MANDREL_ANCHOR_STRICT_SESSION_KEYING to restore the legacy shared-key behavior.`
    );
    this.name = 'AnchorSessionKeyError';
  }
}

class ProjectHandler {
  /**
   * List all projects with optional statistics.
   *
   * `isActive` is computed against the effective scope of the call in flight.
   */
  async listProjects(
    includeStats: boolean = true,
    /** false (default) counts LIVE contexts only; true counts archived too. */
    includeArchived: boolean = false
  ): Promise<ProjectInfo[]> {
    logger.info('📋 Listing all projects...');

    try {
      const result = await listProjectRows(db, includeStats, includeArchived);

      // Get current project ID once before mapping (now async)
      // PROJECT-SCOPE: effective — `isActive` must name the project THIS caller's reads and
      // writes are scoped to (no surface may report a different project
      // than the one writes land in), so it is the effective scope for the caller's session.
      const currentProjectId = await this.getCurrentProjectId();

      const projects: ProjectInfo[] = result.rows.map(row => ({
        id: row.id,
        name: row.name,
        description: row.description,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        gitRepoUrl: row.git_repo_url,
        rootDirectory: row.root_directory,
        metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
        contextCount: includeStats ? parseInt(row.context_count || '0') : undefined,
        isActive: currentProjectId === row.id
      }));

      logger.info(`✅ Found ${projects.length} projects`);
      return projects;

    } catch (error) {
      logger.error('❌ Failed to list projects', error as Error);
      throw new Error(`Failed to list projects: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Create a new project, and its creator's access grant in the same transaction
   * (services/projectCreateGrant.ts decides the grantee from the call).
   */
  async createProject(request: CreateProjectRequest, call?: CallContext): Promise<ProjectInfo> {
    logger.info(`🆕 Creating new project: "${request.name}"`);

    // Refuses an unhonourable delegation BEFORE anything is read or written; its classified
    // status (403) must reach the transport, so it is outside the wrapping catch below.
    const grantee = await resolveProjectCreateGrantee(call);

    try {
      // Validate name uniqueness
      const existingCheck = await readProjectIdByName(db, request.name);
      if (existingCheck.rows.length > 0) {
        throw new Error(`Project with name "${request.name}" already exists`);
      }

      // Insert new project (status defaults to 'active' at the DB level when omitted)
      const row = await createProjectWithCreatorGrant(call, grantee, {
        name: request.name,
        description: request.description || null,
        status: request.status || null,
        gitRepoUrl: request.gitRepoUrl || null,
        rootDirectory: request.rootDirectory || null,
        metadata: request.metadata || {},
      });
      const project: ProjectInfo = {
        id: row.id,
        name: row.name,
        description: row.description,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        gitRepoUrl: row.git_repo_url,
        rootDirectory: row.root_directory,
        metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
        contextCount: 0
      };

      logger.info(`✅ Created project: ${project.id}`);
      return project;

    } catch (error) {
      logger.error('❌ Failed to create project', error as Error);
      throw new Error(`Failed to create project: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * COUNT-FREE project resolver.
   *
   * The name/id → record lookup that most callers actually need. It reads ONLY the projects
   * row (id, name and the other non-aggregate columns) — no statement over `contexts` — so
   * it is a primary-key / unique-name index lookup (0.021 ms) instead of the 12.1 ms
   * full-scan the counting lookup paid on every call. `contextCount` is left UNDEFINED
   * ("not measured"), never a fabricated 0. Callers that DISPLAY a count use getProject().
   */
  async resolveProject(identifier: string): Promise<ProjectInfo | null> {
    return resolveProjectRecord(identifier);
  }

  /**
   * Get project details by ID or name, INCLUDING the context count. Use this only where the
   * count is displayed (project_info, briefing, switch); everything else uses resolveProject().
   *
   * The count is a scalar `count(*)` subquery over `contexts` filtered to the project, so the
   * live-contexts partial index can serve it; archived contexts are excluded unless
   * `includeArchived`.
   *
   * `isActive` is measured against the effective scope of the call in flight.
   */
  async getProject(identifier: string, includeArchived: boolean = false): Promise<ProjectInfo | null> {
    return lookupProject(identifier, includeArchived);
  }

  /**
   * THE EFFECTIVE PROJECT SCOPE for the call currently running.
   * This is the accessor the whole tree resolves projects through,
   * and it is therefore where the precedence ladder is honoured — NOT the tool's schema.
   *
   *   rung 2 BINDING     — an `X-Mandrel-Project` / `MANDREL_PROJECT_ID` client binding
   *                        wins outright, for what queries USE *and* what tools REPORT.
   *   rung 3 SCOPE       — otherwise, the D3 ladder's answer for the call; a call with no
   *                        CallContext has no principal and resolves to null.
   *
   * (rung 1, an explicit per-call project argument, is resolved upstream at the route gate
   * and never reaches here — a tool given an explicit project does not ask for "current".)
   *
   * NOTE the binding is consulted first: within a bound call the effective project IS the
   * binding, full stop. A caller that
   * genuinely wants the human/interactive slot must say so by name — that is what
   * getInteractiveProjectId is for, and every such call site is accounted for by
   * `src/tests/projectScopeChokePoint.contract.test.ts`.
   *
   * PROJECT-SCOPE: accessor-definition — the effective-scope accessor itself; binding (rung 2)
   * beats the interactive slot (rung 3).
   */
  async getCurrentProjectId(): Promise<string | null> {
    return effectiveProjectId();
  }

  /**
   * rung 3 ONLY — the connection's INTERACTIVE current project, i.e. what `project_switch`
   * set. THE HUMAN PATH (services/projectBinding.ts:13-15). Never consults the binding.
   *
   * Callers that want this rather than the effective scope are the ones VALIDATING or
   * DISPLAYING rung 3 itself (the switch validator proving a switch landed; project_current
   * showing the interactive slot alongside the effective one). Everything else wants
   * getCurrentProjectId.
   *
   * PROJECT-SCOPE: accessor-definition — the rung-3 accessor itself; deliberately
   * binding-blind.
   */
  async getInteractiveProjectId(): Promise<string | null> {
    const principalCall = principalSwitchCall();
    return principalCall ? readPrincipalInteractiveProject(principalCall) : null;
  }

  /**
   * The EFFECTIVE current project's full record (binding-aware — see getCurrentProjectId).
   *
   * PROJECT-SCOPE: accessor-definition — the effective-scope record accessor.
   */
  async getCurrentProject(): Promise<ProjectInfo | null> {
    // PROJECT-SCOPE: effective — this IS the effective-scope accessor's own resolution.
    const projectId = await this.getCurrentProjectId();
    if (!projectId) {
      return null;
    }

    return await this.getProject(projectId);
  }

  /**
   * Count-free sibling of getCurrentProject: the effective current project's
   * id/name/status record with NO context count. For callers that only need which project
   * (event logger, write echo, last-resort write scope, session resolution); project_current
   * and briefing, which display a count, keep getCurrentProject.
   *
   * PROJECT-SCOPE: effective — same resolution as getCurrentProject.
   */
  async getCurrentProjectResolved(): Promise<ProjectInfo | null> {
    // PROJECT-SCOPE: effective — delegates to the effective-scope record resolution below the handler layer.
    return effectiveProjectRecord();
  }

  /**
   * The INTERACTIVE (rung 3) current project's full record. The binding-blind sibling of
   * getCurrentProject — used where rung 3 itself is the subject, not the answer.
   *
   * PROJECT-SCOPE: accessor-definition — the rung-3 record accessor.
   */
  async getInteractiveProject(): Promise<ProjectInfo | null> {
    // PROJECT-SCOPE: rung3 — the interactive slot is the subject of this read, by definition.
    const projectId = await this.getInteractiveProjectId();
    if (!projectId) {
      return null;
    }

    return await this.resolveProject(projectId);
  }

  /**
   * Switch to a project (by ID or name) and set as current
   * Enhanced with TS012 validation framework
   */
  async switchProject(identifier: string, sessionId: string): Promise<ProjectInfo> {
    logger.info(`🔄 Switching to project: "${identifier}" (session: ${sessionId.substring(0, 8)}...)`);

    // Basic validation for backwards compatibility
    const project = await this.getProject(identifier);
    if (!project) {
      throw new Error(`Project "${identifier}" not found`);
    }

    // A switch lands only in principal_project_state (a failed write fails it). A call with no
    // CallContext has no principal to persist under, so it is refused.
    const principalCall = principalSwitchCall();
    if (!principalCall) throw new PrincipalSwitchRefusedError('the call carries no CallContext, so the switch has no principal to persist under.');
    await persistPrincipalSwitch(principalCall, project.id, sessionId);
    // Keep the connection's session DB row in sync with its current project.
    // Scope STRICTLY to THIS connection's own active session — never global.
    recordConnectionProjectSwitch(sessionId, project.id);
    await this.syncSessionProject(sessionId, project.id);

    logger.info(`✅ Switched to project: ${project.name}`);
    return { ...project, isActive: true };
  }

  /**
   * Sync the DB `sessions` row to the current project for a SINGLE connection's
   * active session only (per-connection isolation — an earlier change).
   *
   * `connectionId` is the key used throughout the project handler (the route layer
   * passes context.connectionId as `sessionId`). The DB session that belongs to that
   * connection is resolved via ActiveSessionStore — which is itself connection-scoped.
   * If the connection has no bound DB session (e.g. internal/default callers), this is
   * a no-op: there is nothing to keep in sync, and we MUST NOT touch any other row.
   *
   * The UPDATE is always pinned to `WHERE id = <that one session id>`, so switching
   * project on connection A can never alter connection B's session row.
   */
  private async syncSessionProject(connectionId: string, projectId: string): Promise<void> {
    try {
      const activeSessionId = ActiveSessionStore.get(connectionId);
      if (!activeSessionId) {
        logger.info(
          `ℹ️  No active DB session bound to connection ${connectionId.substring(0, 8)}...; skipping session project sync`
        );
        return;
      }

      // only a session with NO content yet follows the switch (re-pin).
      // One that already holds work stays in the project it was working in — it is DETACHED from
      // this connection (cache cleared, row and its open state untouched) so the next action
      // resumes/creates the connection's session IN the new project, and switching back finds
      // this one again instead of minting a duplicate.
      if (await SessionRepo.hasContent(activeSessionId)) {
        ActiveSessionStore.clear(connectionId);
        logger.info(
          `ℹ️  Session ${activeSessionId.substring(0, 8)}... has content; left open in its project, detached from connection ${connectionId.substring(0, 8)}... (switch → ${projectId})`
        );
        return;
      }

      const result = await updateSessionProject(db, projectId, activeSessionId);

      if (result.rowCount && result.rowCount > 0) {
        logger.info(
          `✅ Synced session ${activeSessionId.substring(0, 8)}... project_id → ${projectId} (connection ${connectionId.substring(0, 8)}...)`
        );
      } else {
        logger.warn(
          `⚠️  Session ${activeSessionId.substring(0, 8)}... not found while syncing project (already ended?)`
        );
      }
    } catch (error) {
      // Never let a sync failure break the user-facing switch; log and move on.
      logger.error('❌ Failed to sync session project_id during switch', error as Error);
    }
  }

  // Session-scoped keying: the branch POSITION's choke point (the active-thread anchor is retired).

  /** The branch POSITION's choke point; implemented in services/projectLookup.ts. */
  resolvePositionKeys(connectionId: string | undefined): PositionKeying {
    return resolvePositionKeysFor(connectionId);
  }

  /**
   * Update project details
   */
  async updateProject(projectId: string, updates: Partial<CreateProjectRequest>, updateCall?: ProjectDeleteCall): Promise<ProjectInfo> {
    logger.info(`📝 Updating project: ${projectId}`);

    try {
      // Build dynamic update query
      const updateFields: string[] = [];
      const values: unknown[] = [];
      let paramIndex = 1;

      if (updates.name !== undefined) {
        updateFields.push(`name = $${paramIndex}`);
        values.push(updates.name);
        paramIndex++;
      }

      if (updates.description !== undefined) {
        updateFields.push(`description = $${paramIndex}`);
        values.push(updates.description);
        paramIndex++;
      }

      if (updates.status !== undefined) {
        updateFields.push(`status = $${paramIndex}`);
        values.push(updates.status);
        paramIndex++;
      }

      if (updates.gitRepoUrl !== undefined) {
        updateFields.push(`git_repo_url = $${paramIndex}`);
        values.push(updates.gitRepoUrl);
        paramIndex++;
      }

      if (updates.rootDirectory !== undefined) {
        updateFields.push(`root_directory = $${paramIndex}`);
        values.push(updates.rootDirectory);
        paramIndex++;
      }

      if (updates.metadata !== undefined) {
        updateFields.push(`metadata = $${paramIndex}`);
        values.push(JSON.stringify(updates.metadata));
        paramIndex++;
      }

      if (updateFields.length === 0) {
        throw new Error('No update fields provided');
      }

      updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
      values.push(projectId);

      // With a CallContext the UPDATE and its op_events row commit together (services/projectUpdateUow).
      const names = Object.keys(updates).filter((k) => (updates as Record<string, unknown>)[k] !== undefined);
      const row = await runProjectUpdate(db, projectId, names, updateCall, (q) => updateProjectById(q, updateFields, paramIndex, values));
      if (!row) {
        throw new Error(`Project ${projectId} not found`);
      }

      // Get current project ID (now async)
      // PROJECT-SCOPE: effective — the `isActive` flag on the record project_update echoes
      // back. Deliberately NOT session-parameterised: updateProject is administration by id
      // and has no connection argument; under a binding this still reports the effective
      // scope, and for an unbound caller it reads the global slot exactly as it always did.
      const currentProjectId = await this.getCurrentProjectId();

      const project: ProjectInfo = {
        id: row.id,
        name: row.name,
        description: row.description,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        gitRepoUrl: row.git_repo_url,
        rootDirectory: row.root_directory,
        metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata,
        isActive: currentProjectId === row.id
      };

      logger.info(`✅ Updated project: ${project.name}`);
      return project;

    } catch (error) {
      logger.error('❌ Failed to update project', error as Error);
      throw new Error(`Failed to update project: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Count the rows a project owns in EVERY table the schema cascades from `projects`.
   * Used by deleteProject to make the blast radius explicit BEFORE any destructive
   * action, and by the route to describe a project it is refusing to delete.
   *
   * This used to be four hardcoded COUNTs (contexts / technical_decisions / tasks /
   * sessions) while the schema had twenty-four cascading child tables — so a project
   * owning only, say, `analytics_events` rows measured as EMPTY and was deleted without
   * confirmation. The table set is now derived from `pg_constraint`, which the migration
   * that adds a table cannot avoid updating. Full rationale, including why not simply
   * adding the missing twenty: services/projectCascade.ts.
   */
  async getProjectChildCounts(projectId: string): Promise<ProjectChildCounts> {
    return countProjectChildren(projectId);
  }

  /**
   * Delete a project (by id or name).
   *
   * SAFETY POLICY (deliberate):
   *  - Deleting a project cascades into EVERY table whose FK to `projects` is
   *    ON DELETE CASCADE — twenty-four of them today, and whatever the next migration
   *    adds. We therefore:
   *  - REFUSE to delete a non-empty project unless `confirm === true`, returning the
   *    exact child counts the caller would lose (no mutation on the refusal path).
   *  - REFUSE to delete the currently-active project (avoids pulling it out from
   *    under a live connection).
   *  - REFUSE to delete the last remaining project.
   * An empty project (no children) deletes without requiring confirm.
   *
   * "Empty" is decided by `isProjectEmpty` over the schema-derived counts, NOT by a sum
   * over a hardcoded table list, and NOT by `counts.total > 0` — a total of 0 is also
   * what an UNMEASURABLE project reports, and those two must not share an answer. See
   * services/projectCascade.ts.
   */
  async deleteProject(identifier: string, confirm: boolean = false, deleteCall?: ProjectDeleteCall): Promise<DeleteProjectResult> {
    logger.info(`🗑️  Delete requested for project: "${identifier}" (confirm=${confirm})`);

    const project = await this.resolveProject(identifier);
    if (!project) {
      throw new Error(`Project "${identifier}" not found`);
    }

    const counts = await this.getProjectChildCounts(project.id);

    // Guard: never delete the last remaining project.
    const allProjects = await this.listProjects(false);
    if (allProjects.length <= 1) {
      return {
        deleted: false,
        // Decided BEFORE the confirm gate: `confirm: true` returns this same refusal, so a
        // consumer must not tell the caller to retry with confirmation.
        reason: 'last_project',
        projectName: project.name,
        counts,
        message:
          `❌ Refusing to delete "${project.name}": it is the last remaining project. ` +
          `At least one project must exist.\n` +
          `Blast radius: ${describeProjectChildCounts(counts)}.`,
      };
    }

    // Guard: never delete the currently-active project out from under a connection.
    // PROJECT-SCOPE: effective — a bound client must not be able to delete the project it is
    // bound to (that is the project its own writes are landing in). Left on the DEFAULT
    // session slot on purpose: the CALLER-scoped half of this guard lives in the route
    // (routes/project.routes.ts handleDelete), which passes its connection id; this one is the
    // handler-level backstop for the global slot and keeping it un-parameterised preserves it.
    const currentProjectId = await this.getCurrentProjectId();
    if (currentProjectId === project.id) {
      return {
        deleted: false,
        // Also decided before the confirm gate — futile to retry; switch project first.
        reason: 'active_project',
        projectId: project.id,
        projectName: project.name,
        counts,
        message:
          `❌ Refusing to delete "${project.name}": it is the currently active project. ` +
          `Switch to another project first (${opCall('project_switch')}), then delete.\n` +
          `Blast radius: ${describeProjectChildCounts(counts)}.`,
      };
    }

    // Guard: refuse non-empty (or unmeasurable) deletes without explicit confirmation.
    // NO mutation here. The predicate and the sentence below are the same object read
    // twice — `isProjectEmpty` and `describeProjectChildCounts` both derive from
    // `counts.byTable`, so the message can never name a table the gate did not count.
    if (!isProjectEmpty(counts) && !confirm) {
      return {
        deleted: false,
        // THE ONE RETRYABLE REFUSAL: re-running with { confirm: true } proceeds.
        reason: 'needs_confirmation',
        projectId: project.id,
        projectName: project.name,
        counts,
        message:
          `⚠️  Refusing to delete project "${project.name}" without confirmation.\n` +
          `Deleting it will CASCADE-DELETE ${describeProjectChildCounts(counts)}.\n` +
          `Re-run with { confirm: true } to permanently delete the project and all of the above.`,
      };
    }

    // Perform the delete (FKs cascade) and append its op_events row, in one unit of work.
    await runProjectDelete(db, project.id, deleteCall);

    const lostSummary = isProjectEmpty(counts)
      ? ''
      : ` Cascade-removed ${describeProjectChildCounts(counts)}.`;

    logger.info(`✅ Deleted project: ${project.name} (${project.id})${lostSummary}`);

    return {
      deleted: true,
      projectId: project.id,
      projectName: project.name,
      counts,
      message: `✅ Deleted project "${project.name}".${lostSummary}`,
    };
  }
}

// Export singleton instance
export const projectHandler = new ProjectHandler();

// The switch validator (a service) drives the handler through this port rather than importing it.
registerProjectSwitchPort(projectHandler);
