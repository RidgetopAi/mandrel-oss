/**
 * React Query hooks the ProjectContext rides: the global projects list and the newest
 * session's project.
 */

import { queryKeys } from '../lib/queryKeys';
import { useQuery } from '@tanstack/react-query';
import type { Project } from '../types/project';
import { api } from '../api';

type ProjectsQueryData = {
  projects: Project[];
  total: number;
  raw: { success: true; data?: { projects: Project[]; total: number } };
  data?: { projects: Project[]; total: number };
};

/** The newest session's project, or null when no session qualifies. */
export type LatestSessionData = {
  session: { project_id: string; project_name: string; started_at: string | null } | null;
};

const projectQueryKeys = queryKeys.projects;


/**
 * Hook to fetch paginated projects list
 */
export const useProjects = (
  params?: {
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  },
  options?: {
    enabled?: boolean;
  }
) => {
  return useQuery({
    queryKey: projectQueryKeys.list(params),
    // THE UNIFIED CLIENT, NOT THE GENERATED SERVICE (Reviewer B4). `api.projects.list()`
    // is global by construction — it sends the resolver's explicit `project_id=all`
    // sentinel. `ProjectsService.getProjects` cannot: its generated signature has no
    // project param, so it could only be scoped by `OpenAPI.HEADERS` →
    // `resolveProjectHeader()`, which after the ambient pinning ALWAYS names the user's
    // default. That returned a one-element list and left every <ProjectSelect> with a
    // single option — the project you were already on.
    //
    // `page`/`limit`/`sortBy`/`sortOrder` are dropped rather than forwarded: no caller
    // passes them (ProjectContext calls `useProjects({})`, the only consumer), and the
    // backend `GET /projects` handler does not paginate — it returns every row the scope
    // allows. Forwarding params the endpoint ignores would be a contract that looks
    // honoured and is not.
    queryFn: async () => {
      const projects = (await api.projects.list()) as unknown as Project[];
      return { success: true as const, data: { projects, total: projects.length } };
    },
    staleTime: 1000 * 60 * 5,
    enabled: options?.enabled,
    select: (response): ProjectsQueryData => ({
      projects: (response.data?.projects ?? []) as Project[],
      total: response.data?.total ?? 0,
      raw: response as ProjectsQueryData['raw'],
      data: response.data as ProjectsQueryData['data'],
    }),
  });
};

/**
 * Hook to fetch the MOST RECENT session's project — ONE row, no counts.
 *
 * Replaces `useAllSessions`: the app-wide ProjectContext fetched every
 * session, with a per-row count subquery, only to read the newest one's project as its
 * fallback (19% of prod DB time). The server applies the caller's project scope.
 * Invalidated by every `['sessions']` SSE event like the old query, but a refetch is now
 * a one-row read.
 */
export const useLatestSession = (options: { enabled?: boolean } = {}) => {
  return useQuery({
    queryKey: queryKeys.sessions.latest(),
    queryFn: () => api.projects.latestSession(),
    staleTime: 1000 * 60 * 5, // 5 minutes
    enabled: options.enabled ?? true,
    select: (session): LatestSessionData => ({ session }),
  });
};
