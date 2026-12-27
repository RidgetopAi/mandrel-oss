/**
 * Project resolution for sessions
 * Implements TS010 project inheritance hierarchy
 */

import { db } from '../../../../config/database.js';
import { randomUUID } from 'crypto';
import { effectiveProjectRecord } from '../../../projectLookup.js';
import { logger } from '../../../../utils/logger.js';
import { DEFAULT_PERSONAL_PROJECT_NAME } from '../../../../config/defaultProjectConfig.js';
import { createSessionFallbackProject, type SessionFallbackProjectValues } from '../../../sessionFallbackProjectUow.js';
import {
  readBootstrapProject,
  readNewestProjectId,
} from '../../../../repos/projectsRepo.js';

/**
 * Resolve project for a new session using TS010 hierarchy:
 * 1. Current project (from project handler context)
 * 2. System default project (aidis-bootstrap)
 * 3. Create personal project
 */
export async function resolveProjectForSession(sessionId: string): Promise<string | null> {
  try {
    logger.info(`🔍 Resolving project for session ${sessionId} using TS010 hierarchy...`);

    // 1. Check current project from project handler context
    try {
      // PROJECT-SCOPE: effective — step 1 of the TS010 hierarchy is "the project this caller
      // is scoped to", which under a binding is the binding (it must beat the
      // fallbacks below; the retired metadata.is_primary flag is no longer read).
      const currentProject = await effectiveProjectRecord();
      if (currentProject && currentProject.id && currentProject.id !== '00000000-0000-0000-0000-000000000000') {
        logger.info(`✅ Using current project: ${currentProject.name} (${currentProject.id})`);
        return currentProject.id;
      }
    } catch (error) {
      const err = error as Error;
      logger.info('⚠️  Could not access current project context', { metadata: { message: err.message } });
    }

    // 2. Check for system default project (aidis-bootstrap)
    const systemDefaultResult = await readBootstrapProject(db);
    if (systemDefaultResult.rows.length > 0) {
      const project = systemDefaultResult.rows[0];
      logger.info(`✅ Using system default project: ${project.name} (${project.id})`);
      return project.id;
    }

    // 3. Create personal project as fallback
    logger.info('🔧 Creating personal project as fallback...');
    const newProjectId = randomUUID();
    const projectParams = [
      newProjectId,
      DEFAULT_PERSONAL_PROJECT_NAME,
      'Auto-created personal project for session management',
      JSON.stringify({
        auto_created: true,
        created_for: 'ts010_session_management',
        is_personal: true,
        created_by: 'aidis-session-tracker',
        ts010_fallback: true
      }),
      new Date()
    ];

    await createSessionFallbackProject(projectParams as SessionFallbackProjectValues);
    logger.info(`✅ Created personal project: ${newProjectId}`);
    return newProjectId;

  } catch (error) {
    logger.error('❌ Failed to resolve project for session', error as Error);

    // Emergency fallback - try to find ANY project
    try {
      const anyResult = await readNewestProjectId(db);
      if (anyResult.rows.length > 0) {
        const projectId = anyResult.rows[0].id;
        logger.info(`⚠️  Emergency fallback to any project: ${projectId}`);
        return projectId;
      }
    } catch (fallbackError) {
      logger.error('❌ Emergency fallback also failed', fallbackError as Error);
    }

    logger.info('⚠️  No project resolution possible, returning null');
    return null;
  }
}
