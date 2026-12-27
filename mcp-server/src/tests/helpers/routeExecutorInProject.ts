/**
 * routeExecutor for tests whose fixture project must be the caller's current project. A caller with
 * a principal has no project until it picks one (the ladder answers none when the database holds
 * several projects), so each call first switches the caller, under its own connection and actor,
 * to the named project, then makes the call. Built on routeExecutorServiceCall, so the caller is
 * the instance service principal and every other context field passes through unchanged.
 */
import { routeExecutor as route } from './routeExecutorServiceCall.js';

type RouteArgs = Parameters<typeof route>;

export function routeExecutorInProject(project: () => string): (toolName: RouteArgs[0], args: RouteArgs[1], context?: RouteArgs[2]) => ReturnType<typeof route> {
  return async (toolName, args, context) => {
    if (!toolName.startsWith('project_')) await route('project_switch', { project: project() }, context);
    return route(toolName, args, context);
  };
}
