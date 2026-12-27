import { Router , type RequestParamHandler } from 'express';
import { GitController } from '../controllers/git';
import { authenticateToken } from '../middleware/auth';
import { validateUUIDParam } from '../middleware/validation';
import { authorizeEntityPathParam } from '../services/entityProjectScope';

/**
 * Git Routes
 * Endpoints for reading git stats
 */

const router = Router();

// Routes below require authentication
router.use(authenticateToken);

/**
 * AUTHORIZE THE ENTITY PATH PARAM (an earlier task — the entity-detail half).
 *
 * Covers GET /session/:sessionId/stats.
 * Registered as `router.param`, so it runs during ROUTING for every route on this router
 * that carries `:sessionId` — including ones nobody has written yet. That inheritance is the
 * whole point; the list-shaped alternative is what left these open while
 * `/api/projects/:id` next door was tight.
 *
 * Fail-closed and NON-DISCLOSING: a row that does not exist and a row the caller may not
 * have both answer 403, matching authorizeProjectPathParam. See services/entityProjectScope.ts.
 */
const authorizeSessionIdParam: RequestParamHandler = (req, res, next, value) =>
  authorizeEntityPathParam('session')(
    req as unknown as Parameters<ReturnType<typeof authorizeEntityPathParam>>[0],
    res as unknown as Parameters<ReturnType<typeof authorizeEntityPathParam>>[1],
    next,
    String(value)
  );
router.param('sessionId', authorizeSessionIdParam);


// GET /git/session/:sessionId/stats - Get git stats for a session
router.get('/session/:sessionId/stats', validateUUIDParam('sessionId'), GitController.getSessionGitStats);

export default router;
