/**
 * routeExecutor for tests that drive the dispatcher as the instance (service) principal. A call
 * that reaches routeExecutor with no CallContext is answered 503 [PROJECT_ACCESS_UNCHECKED] under
 * enforce, so this gives a context that has none the CallContext production builds: the
 * instance service principal, naming the context's own actor and connection. The context's
 * actor and every other field pass through unchanged; a context that already carries `call`
 * passes through untouched.
 */
import { routeExecutor as route } from '../../routes/index.js';
import { withTestCall } from './gatewayDispatch.js';

type RouteArgs = Parameters<typeof route>;

export async function routeExecutor(toolName: RouteArgs[0], args: RouteArgs[1], context?: RouteArgs[2]): ReturnType<typeof route> {
  if (context?.call) return route(toolName, args, context);
  return route(toolName, args, await withTestCall(context ?? {}));
}
