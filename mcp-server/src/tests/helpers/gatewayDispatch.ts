/**
 * dispatchGateway for tests: the production signature requires a context whose `call` is a
 * branded CallContext, so this adds a real one (built through `fromTransport`, see
 * testCallContext) to whatever context the test supplies. Lives under tests/ so production
 * cannot import it.
 *
 * The call names the caller's connection and actor, and its principal is the instance service
 * row when a database is reachable (a call with a CallContext keeps its interactive project in
 * that principal's own state rows, so a test that switches project and then calls without
 * naming one needs a principal that can own a state row); otherwise the fixed test principal.
 */
import { db } from '../../config/database.js';
import type { RouteContext } from '../../routes/index.js';
import type { CallContext } from '../../identity/callContext.js';
import type { Principal } from '../../identity/resolvePrincipal.js';
import type { McpResponse } from '../../utils/mcpFormatter.js';
import { TEST_RESOLVED_PRINCIPAL, testCallContext } from './testCallContext.js';

let principal: Promise<Principal> | undefined;

function instancePrincipal(): Promise<Principal> {
  principal ??= db
    .query(`SELECT id, username, role FROM principals WHERE kind = 'service' AND is_active = true LIMIT 1`)
    .then((r): Principal => (r.rows[0]
      ? { status: 'resolved', id: r.rows[0].id, kind: 'service', handle: r.rows[0].username, role: r.rows[0].role }
      : TEST_RESOLVED_PRINCIPAL))
    .catch(() => TEST_RESOLVED_PRINCIPAL);
  return principal;
}

/** `ctx` plus a CallContext naming its connection and actor (unchanged when it already has one). */
export async function withTestCall(ctx: RouteContext = {}): Promise<RouteContext & { call: CallContext }> {
  const call = ctx.call ?? testCallContext(
    {
      ...(ctx.actor ? { actor: ctx.actor } : {}),
      ...(ctx.connectionId ? { declared: { connectionId: ctx.connectionId } } : {}),
    },
    await instancePrincipal()
  );
  return { ...ctx, call };
}

type Dispatch = (gateway: string, args: any, ctx: RouteContext & { call: CallContext }) => Promise<McpResponse>;

/**
 * Wrap the production `dispatchGateway` (which each test imports itself, so the test stays
 * tied to the gateway entry module) so the call carries a CallContext.
 */
export function bindTestCall(dispatch: Dispatch): (gateway: string, args: unknown, ctx?: RouteContext) => Promise<McpResponse> {
  return async (gateway, args, ctx = {}) => dispatch(gateway, args, await withTestCall(ctx));
}
