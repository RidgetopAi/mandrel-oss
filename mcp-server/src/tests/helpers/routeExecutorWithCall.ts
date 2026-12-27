/**
 * routeExecutor for tests whose caller is a resolved principal. A bare `{ connectionId }` context
 * has no CallContext, and a call with no CallContext has no principal: project_switch refuses it
 * and an unbound write resolves to no project. This wrapper gives such a context the principal
 * CallContext `principalCtx` builds for that connection (and actor). The actor defaults to one
 * derived from the connection, so a switch and the calls after it share a handle row; a context
 * that already carries `call` passes through untouched.
 */
import { routeExecutor as route } from '../../routes/index.js';
import { ensureTestPrincipal, principalCtx } from './principalCtx.js';

type RouteArgs = Parameters<typeof route>;

export async function routeExecutor(toolName: RouteArgs[0], args: RouteArgs[1], context?: RouteArgs[2]): ReturnType<typeof route> {
  if (!context || context.call) return route(toolName, args, context);
  await ensureTestPrincipal();
  const pc = principalCtx(context.declaredConnectionId ?? context.connectionId ?? 'rwc-default', context.actor);
  return route(toolName, args, { ...context, actor: pc.actor, call: pc.call });
}
