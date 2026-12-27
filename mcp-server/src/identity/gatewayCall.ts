/**
 * gatewayCall — the gateway (POST/GET/DELETE /mcp) builds the CallContext per HTTP REQUEST and
 * hands it to the tool call through the SDK's per-message `extra.authInfo`, not through the
 * session entry (W3.2 punch 9, shadow: carried, never read).
 *
 * The session entry is shared by every request on one Mcp-Session-Id, so anything stamped on it
 * is last-writer-wins across concurrent requests. `req.auth` is read by the SDK per message, so
 * a context attached to THIS request reaches exactly THIS request's tool call.
 *
 * The auth carrier never holds the bearer: `token` is always ''. A build failure leaves `call`
 * undefined (logged by name, counted `none-built`) and changes nothing else.
 */
import type { Request } from 'express';
import { GATEWAY_AUTH_CALL_KEY, GATEWAY_AUTH_CLIENT_ID } from '../config/callContextConfig.js';
import type { CallContext } from './callContext.js';
import { countCall, tryBuild, type CallObservation } from './buildTransportCall.js';
import { mcpTransportFacts } from './transportFacts.js';

interface AuthCarrier {
  token: string;
  clientId: string;
  scopes: string[];
  extra: Record<string, unknown>;
}

/** Build this request's context, attach it as `req.auth` and return it (undefined when none could be built). Never throws. */
export async function attachGatewayCall(
  req: Request,
  actor: string | undefined,
  mcpSessionId: string | undefined
): Promise<CallContext | undefined> {
  const call = await tryBuild('mcp', () => mcpTransportFacts(req, actor, mcpSessionId));
  const carrier: AuthCarrier = { token: '', clientId: GATEWAY_AUTH_CLIENT_ID, scopes: [], extra: { [GATEWAY_AUTH_CALL_KEY]: call } };
  (req as Request & { auth?: AuthCarrier }).auth = carrier;
  return call;
}

/** The CallContext the SDK delivered with this message (undefined when none was attached). */
export function callFromExtra(extra: { authInfo?: { extra?: Record<string, unknown> } } | undefined): CallContext | undefined {
  return extra?.authInfo?.extra?.[GATEWAY_AUTH_CALL_KEY] as CallContext | undefined;
}

/** Count one gateway tool call under entry 'mcp' and return the context unchanged. */
export function countGatewayCall(call: CallContext | undefined, obs: CallObservation): CallContext | undefined {
  countCall('mcp', call?.credential.kind ?? 'none', call, obs);
  return call;
}
