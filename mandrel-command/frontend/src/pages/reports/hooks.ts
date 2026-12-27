/**
 * Reports data hooks — `api.contexts.*` through react-query (no second client).
 * A report is a context of type `report`; read state is `metadata.readAt` (set by
 * the reader on first open; single shared state, not per-user).
 */
import React from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { queryKeys } from '../../lib/queryKeys';
import type { UsePageProject } from '../../hooks/usePageProject';
import type { Context } from '../../types/context';
import { REPORTS_CONFIG } from './config';

export type RequestScope = UsePageProject['scope'];

export interface ReportsListParams {
  projectId: string | undefined;
  scope: RequestScope;
  /** Empty/undefined = all sources. */
  source?: string;
  enabled?: boolean;
}

/** The report list, newest first, paged via "load more". */
export function useReportsList(params: ReportsListParams) {
  const { projectId, scope, source, enabled = true } = params;
  const q = useInfiniteQuery({
    queryKey: queryKeys.reports.list(projectId, source || null),
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api.contexts.search(
        {
          type: REPORTS_CONFIG.contextType,
          project_id: projectId,
          source: source || undefined,
          limit: REPORTS_CONFIG.pageSize,
          offset: pageParam,
          sort_by: REPORTS_CONFIG.sortBy,
          sort_order: REPORTS_CONFIG.sortOrder,
        },
        scope(),
      ),
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + p.contexts.length, 0);
      return last.contexts.length > 0 && loaded < (last.total ?? 0) ? loaded : undefined;
    },
    enabled,
    staleTime: REPORTS_CONFIG.staleTimeMs,
  });

  const reports = React.useMemo<Context[]>(
    () => (q.data?.pages ?? []).flatMap((p) => p.contexts),
    [q.data],
  );
  return {
    reports,
    total: q.data?.pages[0]?.total ?? 0,
    isLoading: q.isLoading,
    isError: q.isError,
    error: q.error,
    hasNextPage: q.hasNextPage,
    isFetchingNextPage: q.isFetchingNextPage,
    fetchNextPage: q.fetchNextPage,
  };
}

/** Stamp metadata.readAt (ISO now) on a report; refreshes the list and the nav badge. */
export function useMarkReportRead(scope: RequestScope) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.contexts.update(id, { metadata: { readAt: new Date().toISOString() } }, scope()),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.reports.all });
    },
  });
}

/**
 * The nav badge's unread total — a `limit:1` search, read `total` (mirrors
 * `useOpenDecisionCount`). Rides the AMBIENT project scope: the sidebar is global
 * chrome, not a page.
 */
export function useUnreadReportCount(enabled = true) {
  return useQuery<number>({
    queryKey: queryKeys.reports.unreadCount(),
    queryFn: async () => {
      const result = await api.contexts.search({
        type: REPORTS_CONFIG.contextType,
        unread: true,
        limit: 1,
        offset: 0,
      });
      return result.total ?? 0;
    },
    enabled,
    staleTime: REPORTS_CONFIG.badgeStaleTimeMs,
    refetchInterval: REPORTS_CONFIG.badgeRefetchIntervalMs,
  });
}
