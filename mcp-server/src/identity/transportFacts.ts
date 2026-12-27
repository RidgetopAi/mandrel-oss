/**
 * transportFacts — what a transport KNOWS about a call, read in ONE place (W3.2 punch 8).
 *
 * Flat and REST: X-Actor-ID, X-Connection-ID (declaredConnectionIdOf's rule), X-Loop-ID,
 * X-Mandrel-Project, the request id (the W0.1 correlation id) and the verified credential
 * (kind recorded by the guards; an API token's owner row id and token id from
 * `oauthSubject.claims`). stdio: the instance principal, the handle from MANDREL_ACTOR.
 *
 * Pure readers: no DB, no resolution. The principal is resolved by buildTransportCall.
 */
import type { Request } from 'express';
import {
  DECLARED_ACTOR_HEADER,
  DELEGATED_BY_HEADER,
  STDIO_ACTOR_ENV,
  type CallTokenRole,
  type CredentialKind,
} from '../config/callContextConfig.js';
import { PROJECT_BINDING_HEADER } from '../config/projectBindingConfig.js';
import { LOOP_ID_HEADER } from '../config/positionKeyConfig.js';
import { declaredConnectionIdOf } from '../config/sessionConfig.js';
import { ACTOR_ANONYMOUS } from '../config/actorRegistry.js';
import { CorrelationIdManager } from '../utils/logger.js';
import type { CallDeclared, TransportFacts } from './callContext.js';
import type { CredentialFacts } from './resolvePrincipal.js';

export interface TransportCallFacts {
  readonly facts: TransportFacts;
  /** What the principal resolver needs (kind, verified sub, verified claims). */
  readonly credential: CredentialFacts;
}

/** The credential kind a guard recorded on the request; `none` when nothing was checked. */
export function credentialKindOf(req: Pick<Request, 'mandrelCredential'>): CredentialKind {
  return req.mandrelCredential?.kind ?? 'none';
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

/** Everything an HTTP transport knows about one request. `actor` is the transport's derived actor. */
function httpTransportFacts(
  entry: 'flat' | 'mcp' | 'rest',
  req: Request,
  actor: string | undefined,
  transportConnectionId?: string
): TransportCallFacts {
  const kind = credentialKindOf(req);
  const subject = req.oauthSubject;
  const isToken = kind === 'api_token';
  const declared: CallDeclared = {
    handle: str(req.header(DECLARED_ACTOR_HEADER)),
    connectionId: declaredConnectionIdOf(req.header('X-Connection-ID')),
    loopId: str(req.header(LOOP_ID_HEADER)),
    projectBinding: str(req.header(PROJECT_BINDING_HEADER)),
    delegatedBy: str(req.header(DELEGATED_BY_HEADER)),
  };
  return {
    facts: {
      requestId: CorrelationIdManager.get(),
      entry,
      credential: {
        kind,
        id: isToken ? str(subject?.claims?.api_token_id) : undefined,
        tokenRole: isToken ? ((str(subject?.tokenRole) as CallTokenRole | undefined) ?? null) : null,
      },
      actor: actor ?? ACTOR_ANONYMOUS,
      declared,
      transportConnectionId,
    },
    credential: { kind, sub: subject?.sub, claims: subject?.claims },
  };
}

/** The flat transport (POST /mcp/tools/<tool>): no transport-minted connection id. */
export function flatTransportFacts(req: Request, actor: string | undefined): TransportCallFacts {
  return httpTransportFacts('flat', req, actor);
}

/** The REST surface (/api/decisions/*): same header reads as flat, entry 'rest'; no transport-minted connection id. */
export function restTransportFacts(req: Request, actor: string | undefined): TransportCallFacts {
  return httpTransportFacts('rest', req, actor);
}

/** The gateway (POST/GET/DELETE /mcp): the connection id it minted is the Mcp-Session-Id. */
export function mcpTransportFacts(req: Request, actor: string | undefined, mcpSessionId: string | undefined): TransportCallFacts {
  return httpTransportFacts('mcp', req, actor, mcpSessionId);
}

/** Everything the stdio transport knows: one client over a pipe, the handle from MANDREL_ACTOR. */
export function stdioTransportFacts(env: NodeJS.ProcessEnv = process.env): TransportCallFacts { // env-read: MANDREL_ACTOR
  const handle = str(env[STDIO_ACTOR_ENV]);
  return {
    facts: {
      requestId: CorrelationIdManager.get(),
      entry: 'stdio',
      credential: { kind: 'stdio' },
      actor: handle ?? ACTOR_ANONYMOUS,
      declared: { handle },
    },
    credential: { kind: 'stdio' },
  };
}
