/**
 * Per-request correlation id middleware. Mounted ONCE, app-wide, before auth,
 * so the id covers auth, body parsing and transport logs on every route. run() in logger.ts is
 * the only way the store is opened.
 */
import type { NextFunction, Request, Response } from 'express';
import { CorrelationIdManager, runWithCorrelationId } from '../utils/logger.js';
import { CORRELATION_ID_HEADER, isAcceptableCorrelationId } from '../config/correlationIdConfig.js';

export function correlationIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const inbound = req.headers['x-correlation-id'];
  const id = isAcceptableCorrelationId(inbound) ? inbound : CorrelationIdManager.generate();
  res.setHeader(CORRELATION_ID_HEADER, id);
  runWithCorrelationId(id, () => next());
}
