/**
 * CORS headers for cross-origin requests from the frontend, moved verbatim out of
 * HealthServer#setupMiddleware (to keep healthServer.ts under its file-size
 * ratchet). Behaviour is unchanged: the allowed origin is echoed, preflight answers 200.
 */
import type { NextFunction, Request, Response } from 'express';

export function corsMiddleware(allowedOrigins: readonly string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Version, X-Request-ID, X-Correlation-ID');

    // Handle OPTIONS preflight requests immediately
    if (req.method === 'OPTIONS') {
      res.status(200).end();
      return;
    }

    next();
  };
}
