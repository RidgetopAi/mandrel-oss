/**
 * principalProjectState — the boot seeding of principal-keyed current-project state
 * (W3.2 punch 10, slice plan 3.6).
 *
 *   ensureInstanceDefault        — boot: the instance principal's default project, if NULL.
 *   runPrincipalStateBoot        — the boot step; never throws.
 */
import { db } from '../config/database.js';
import { logger } from '../utils/logger.js';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { BOOTSTRAP_PROJECT_NAME } from '../config/scopeResolutionConfig.js';
import { findInstancePrincipal, findLegacyFallbackProjectId, setDefaultProjectIfNull } from '../repos/principalsRepo.js';

/**
 * Boot: set the instance principal's default_project_id, only when NULL, to exactly what the
 * retired RAM-slot fallback used to pick: 'aidis-bootstrap',
 * else most recently updated. No projects -> NULL stays. Returns the project id it set, or
 * null when it changed nothing.
 */
export async function ensureInstanceDefault(q: Queryable = db): Promise<string | null> {
  const instance = await findInstancePrincipal(q);
  if (!instance) {
    logger.warn('principal-state boot: no instance principal; instance default not seeded');
    return null;
  }
  const projectId = await findLegacyFallbackProjectId(q, BOOTSTRAP_PROJECT_NAME);
  if (!projectId) return null;
  const changed = await setDefaultProjectIfNull(q, instance.id, projectId);
  if (changed) logger.info(`principal-state boot: instance default project set to ${projectId}`);
  return changed ? projectId : null;
}

/** The boot step. Never throws: a failure is logged and boot continues. */
export async function runPrincipalStateBoot(q: Queryable = db): Promise<void> {
  try {
    await ensureInstanceDefault(q);
  } catch (error) {
    logger.warn('⚠️  principal-state boot failed (continuing)', { metadata: { error } });
  }
}
