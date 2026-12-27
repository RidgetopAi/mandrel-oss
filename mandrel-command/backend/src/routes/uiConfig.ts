import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import { getActorLinkRules } from '../config/actorLinkRules';

const router = Router();

// Authenticated: the config is the deployment's, not public.
router.use(authenticateToken);

/**
 * GET /ui-config — per-deployment UI settings the ONE shared frontend build reads at runtime
 *. Today: `actorLinkRules` (default empty). Already-validated; never errors on
 * a bad env value (that is reported once and served as no rules).
 */
router.get('/', (_req, res) => {
  res.json({ success: true, data: { actorLinkRules: getActorLinkRules() } });
});

export default router;
