/**
 * Declarative SSE entity -> React Query key ROOTS table.
 *
 * Every root listed here MUST be a first queryKey element that some real
 * useQuery/useQueries/useInfiniteQuery in non-test src actually uses; that is
 * enforced by sseQueryKeyRoots.test.ts. An invalidation of a key no query uses is a
 * silent no-op, which is how the dashboard (roots ['dashboard', ...]) once never
 * live-updated.
 *
 * The roots come from the query-key factory (queryKeys.ts), so a root cannot drift from the
 * keys the queries really use. The "current project" is derived from useProjects()
 * (queryKeys.projects.list), so it is covered by the 'projects' root.
 */
import type { AidisEntity } from '../types/events';
import { queryKeys, type QueryKeyRoot } from './queryKeys';

export type { QueryKeyRoot };

export const DASHBOARD_ROOT: QueryKeyRoot = queryKeys.dashboard.all;

export const SSE_ENTITY_QUERY_ROOTS: Readonly<Record<AidisEntity, readonly QueryKeyRoot[]>> = {
  tasks: [queryKeys.tasks.all, DASHBOARD_ROOT],
  contexts: [queryKeys.contexts.all, DASHBOARD_ROOT],
  decisions: [queryKeys.decisions.all, queryKeys.decisionInbox.all, DASHBOARD_ROOT],
  projects: [queryKeys.projects.all, DASHBOARD_ROOT],
  sessions: [queryKeys.sessions.all, DASHBOARD_ROOT],
};

/** Roots refetched when the stream errors (safety net while disconnected). */
export const SSE_ERROR_QUERY_ROOTS: readonly QueryKeyRoot[] = [DASHBOARD_ROOT];

/** Every distinct root in the table, de-duplicated, in first-seen order. */
export function allSseQueryRoots(): QueryKeyRoot[] {
  const seen = new Set<string>();
  const out: QueryKeyRoot[] = [];
  for (const roots of [...Object.values(SSE_ENTITY_QUERY_ROOTS), SSE_ERROR_QUERY_ROOTS]) {
    for (const root of roots) {
      if (!seen.has(root[0])) {
        seen.add(root[0]);
        out.push(root);
      }
    }
  }
  return out;
}
