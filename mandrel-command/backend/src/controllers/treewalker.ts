/**
 * TreeWalkerController — the whole-thread graph + recall_thread story + trust endpoint that
 * lights up the moat's flagship visualizer.
 *
 *   GET /api/treewalker/thread            → walk the LIVE resume anchor (newest ref:resume
 *                                           context in the active project, X-Project-ID scoped)
 *   GET /api/treewalker/:anchorId/thread  → walk an EXPLICIT anchor
 *
 * Returns the standard `{ success, data }` envelope where data is the ThreadGraph the FE
 * `api.treewalker.getThread` expects. A genuinely-empty thread (no resume anchor) returns a
 * 200 with an honest empty graph; an explicit anchor that resolves to nothing → 404.
 */
import { Response } from 'express';
import { AuthenticatedRequest } from '../types/auth';
import { getRequestProjectId } from '../services/projectScopeResolver';
import { TreeWalkerService, AnchorNotFoundError } from '../services/treewalker';
import { TreeWalkerWhyService, WhyRecordNotFoundError } from '../services/treewalkerWhy';
import { TreeWalkerTiersService, splitBranchIds } from '../services/treewalkerTiers';
import { TREEWALKER_CONFIG } from '../config/treewalkerConfig';
import { sendSuccess, sendError } from '../utils/apiResponse';
import { db } from '../database/connection';
import { findProjectName } from '../repos/projectNameRepo';
import { logger } from '../config/logger';
import { resolveListScope } from '../services/projectListScope';

export class TreeWalkerController {
  /** Best-effort project display name for the tree tier (never fails the request). */
  private static async resolveProjectName(projectId?: string): Promise<string | undefined> {
    if (!projectId) return undefined;
    try {
      return await findProjectName(db, projectId);
    } catch (error) {
      logger.warn('TreeWalker resolveProjectName failed', { error, projectId });
      return undefined;
    }
  }

  /** GET /api/treewalker/thread — walk the live resume anchor for the active project. */
  static async getResumeThread(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const scope = await resolveListScope(req);
      const projectName = await TreeWalkerController.resolveProjectName(
        getRequestProjectId(req)
      );
      const graph = await TreeWalkerService.getThread({ scope, projectName });
      sendSuccess(res, graph);
    } catch (error) {
      logger.error('TreeWalker getResumeThread error', { error });
      sendError(res, error, 500, 'Failed to build thread graph');
    }
  }

  /** GET /api/treewalker/trunk — the handoff TIMELINE (PHASE 2 item a): full count +
   *  bounded newest-first entries + per-entry supersession corroboration. Time-ordered
   *  ALWAYS; no supersedes recursion exists on this path (see treewalkerTiers.ts). */
  static async getTrunk(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const scope = await resolveListScope(req);
      sendSuccess(res, await TreeWalkerTiersService.getTrunk(scope));
    } catch (error) {
      logger.error('TreeWalker getTrunk error', { error });
      sendError(res, error, 500, 'Failed to read the trunk timeline');
    }
  }

  /** GET /api/treewalker/branches — the resume surface (PHASE 2 item c): TOP-LEVEL
   *  DRAWERS only (P2, an earlier task — sections are filtered before
   *  the cap, not after), from the `branch_membership` view (migration 086 — recorded
   *  positions only), newest-active first, named by their once-on-the-spine `branch:`
   *  tag else spine title. Each branch also carries sectionCount, and the envelope
   *  carries the honest drawer `total`/`cap`. */
  static async getBranches(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      const idTokens = typeof req.query.ids === 'string' ? splitBranchIds(req.query.ids) : [];
      if (idTokens.length > TREEWALKER_CONFIG.branchIdsMax) {
        sendError(
          res,
          new Error(`ids names ${idTokens.length} branches; the maximum is ${TREEWALKER_CONFIG.branchIdsMax}`),
          400,
          `Too many branch ids (max ${TREEWALKER_CONFIG.branchIdsMax})`,
        );
        return;
      }
      const scope = await resolveListScope(req);
      const raw = Number(req.query.sinceDays);
      const sinceDays = req.query.sinceDays === undefined ? undefined : raw;
      const filter = { q, ids: idTokens.length > 0 ? idTokens : undefined, userId: req.user?.id };
      sendSuccess(res, await TreeWalkerTiersService.getBranches(scope, undefined, undefined, sinceDays, filter));
    } catch (error) {
      logger.error('TreeWalker getBranches error', { error });
      sendError(res, error, 500, 'Failed to read the branch list');
    }
  }

  /** PUT /api/treewalker/branches/:spineId/pin — pin a top-level drawer for the caller.
   *  Idempotent. 404 (one body) for anything that is not a drawer in the caller's scope;
   *  409 past the cap the mcp-server `branch_pin` op enforces (MANDREL_TW_PINS_MAX). */
  static async pinBranch(req: AuthenticatedRequest, res: Response): Promise<void> {
    const spineId = req.params.spineId;
    try {
      if (!req.user) {
        sendError(res, new Error('Authentication required'), 401, 'Authentication required');
        return;
      }
      const scope = await resolveListScope(req);
      const { outcome, max } = await TreeWalkerTiersService.pinBranch(req.user.id, req.user.username, spineId, scope);
      if (outcome === 'not_found') {
        sendError(res, new Error('Branch not found'), 404, 'Branch not found');
        return;
      }
      if (outcome === 'limit') {
        sendError(
          res,
          new Error(`pin limit reached (${max})`),
          409,
          `Pin limit reached (max ${max} per project)`,
        );
        return;
      }
      sendSuccess(res, { spineId, pinned: true });
    } catch (error) {
      logger.error('TreeWalker pinBranch error', { error, spineId });
      sendError(res, error, 500, 'Failed to pin the branch');
    }
  }

  /** DELETE /api/treewalker/branches/:spineId/pin — unpin for the caller. Idempotent. */
  static async unpinBranch(req: AuthenticatedRequest, res: Response): Promise<void> {
    const spineId = req.params.spineId;
    try {
      if (!req.user) {
        sendError(res, new Error('Authentication required'), 401, 'Authentication required');
        return;
      }
      const scope = await resolveListScope(req);
      await TreeWalkerTiersService.unpinBranch(req.user.id, req.user.username, spineId, scope);
      sendSuccess(res, { spineId, pinned: false });
    } catch (error) {
      logger.error('TreeWalker unpinBranch error', { error, spineId });
      sendError(res, error, 500, 'Failed to unpin the branch');
    }
  }

  /** GET /api/treewalker/:anchorId/thread — walk an explicit anchor. */
  static async getThread(req: AuthenticatedRequest, res: Response): Promise<void> {
    const anchorId = req.params.anchorId;
    try {
      const scope = await resolveListScope(req);
      const projectName = await TreeWalkerController.resolveProjectName(
        getRequestProjectId(req)
      );
      const graph = await TreeWalkerService.getThread({ anchorId, scope, projectName });
      sendSuccess(res, graph);
    } catch (error) {
      if (error instanceof AnchorNotFoundError) {
        sendError(res, error, 404, 'Thread anchor not found');
        return;
      }
      logger.error('TreeWalker getThread error', { error, anchorId });
      sendError(res, error, 500, 'Failed to build thread graph');
    }
  }

  /** GET /api/treewalker/record/:id/why — one record's declared causes, the work they
   *  spawned, its (guessed) series and what came just before it on its branch. A record
   *  outside the caller's project scope is a 404 carrying no record fields. */
  static async getWhy(req: AuthenticatedRequest, res: Response): Promise<void> {
    const id = req.params.id;
    try {
      const scope = await resolveListScope(req);
      sendSuccess(res, await TreeWalkerWhyService.getWhy(id, scope));
    } catch (error) {
      if (error instanceof WhyRecordNotFoundError) {
        sendError(res, error, 404, 'Record not found');
        return;
      }
      logger.error('TreeWalker getWhy error', { error, id });
      sendError(res, error, 500, 'Failed to build the why view');
    }
  }
}
