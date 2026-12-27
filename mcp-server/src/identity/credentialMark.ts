/**
 * credentialMark — records WHICH credential a guard accepted on the request (W3.2 punch 8).
 *
 * The static token and a Command JWT both just call next(), and with MCP_BRIDGE_AUTH_ENABLED
 * off nothing is checked, so a reader of the request could not tell static from browser from
 * none. Each guard now calls `acceptCredential(req, next, kind)` where it used to call
 * `next()`. The KIND is recorded, never the secret. An unmarked request reads as `none`.
 */
import type { NextFunction, Request } from 'express';
import type { CredentialKind } from '../config/callContextConfig.js';

export interface MandrelCredentialMark {
  readonly kind: CredentialKind;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by the bearer guards on the credential they accepted (kind only). */
      mandrelCredential?: MandrelCredentialMark;
    }
  }
}

/** Record the accepted credential kind on `req` and continue. */
export function acceptCredential(req: Request, next: NextFunction, kind: CredentialKind): void {
  req.mandrelCredential = { kind };
  next();
}

/** Record the accepted credential kind without continuing (the guard calls next() itself). */
export function markCredential(req: Request, kind: CredentialKind): void {
  req.mandrelCredential = { kind };
}
