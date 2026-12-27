/**
 * THE React Query key factory for the Command UI.
 *
 * Every key handed to useQuery / useQueries / useInfiniteQuery, and every key used to
 * invalidate, cancel, read or write the cache (invalidateQueries, setQueryData,
 * getQueriesData, ...), comes from this module. No other non-test file may spell a key
 * as an array literal; queryKeyLiteralBan.guard.test.ts enforces that.
 *
 * Each member returns EXACTLY the array the call site it replaced used to build, so every
 * cached entry, prefix invalidation and SSE invalidation behaves as before. Members that
 * take arguments return the full key; the argument-free `all` / `lists()` / `statsAll()`
 * style members return the prefix used to invalidate a whole family.
 *
 * Arguments are `unknown`: a key is heterogeneous by design (ids, filters, ranges,
 * nullable scopes) and React Query compares them structurally. Callers keep their own
 * `?? null` normalisation, because it is part of the cache identity.
 *
 * `all` of each group is that group's ROOT (the first key element). The SSE entity table
 * in sseQueryKeyRoots.ts is built from these roots.
 */

/** Spread-friendly alias for a single-element root key such as `['tasks']`. */
export type QueryKeyRoot = readonly [string];

export const queryKeys = {
  auth: {
    all: ['auth'] as const,
    profile: () => [...queryKeys.auth.all, 'profile'] as const,
  },

  analytics: {
    all: ['analytics'] as const,
    trends: (days: unknown, projectId: unknown, actor: unknown) =>
      [...queryKeys.analytics.all, 'trends', days, projectId, actor] as const,
    taskStats: (projectId: unknown, range: unknown) =>
      [...queryKeys.analytics.all, 'taskStats', projectId, range] as const,
    taskLeadTime: (projectId: unknown, range: unknown) =>
      [...queryKeys.analytics.all, 'taskLeadTime', projectId, range] as const,
    productive: (projectId: unknown, days: unknown) =>
      [...queryKeys.analytics.all, 'productive', projectId, days] as const,
    contextsByActor: (days: unknown, projectId: unknown) =>
      [...queryKeys.analytics.all, 'contextsByActor', days, projectId] as const,
    tokenPatterns: (days: unknown, projectId: unknown) =>
      [...queryKeys.analytics.all, 'tokenPatterns', days, projectId] as const,
  },

  attachments: {
    all: ['attachments'] as const,
    forTask: (taskId: unknown) => [...queryKeys.attachments.all, 'list', taskId] as const,
    bulkAll: () => [...queryKeys.attachments.all, 'bulk'] as const,
    bulk: (ids: unknown) => [...queryKeys.attachments.all, 'bulk', ids] as const,
  },

  calendar: {
    all: ['calendar'] as const,
    daySummary: (dateKey: unknown, project: unknown, tz: unknown) =>
      [...queryKeys.calendar.all, 'daySummary', dateKey, project, tz] as const,
    momentum: (fromKey: unknown, toKey: unknown, project: unknown, tz: unknown) =>
      [...queryKeys.calendar.all, 'momentum', fromKey, toKey, project, tz] as const,
    tasks: (limit: unknown, projectId: unknown) =>
      [...queryKeys.calendar.all, 'tasks', limit, projectId] as const,
  },

  contexts: {
    all: ['contexts'] as const,
    byProject: (projectId: unknown) => [...queryKeys.contexts.all, projectId] as const,
    lists: () => [...queryKeys.contexts.all, 'list'] as const,
    list: (projectId: unknown, query: unknown, type: unknown, sort: unknown) =>
      [...queryKeys.contexts.all, 'list', projectId, query, type, sort] as const,
    statsAll: () => [...queryKeys.contexts.all, 'stats'] as const,
    stats: (projectId: unknown) => [...queryKeys.contexts.all, 'stats', projectId] as const,
    detail: (id: unknown) => [...queryKeys.contexts.all, 'detail', id] as const,
    links: (id: unknown) => [...queryKeys.contexts.all, 'links', id] as const,
    related: (id: unknown) => [...queryKeys.contexts.all, 'related', id] as const,
  },

  dashboard: {
    all: ['dashboard'] as const,
    stats: (projectId: unknown) => [...queryKeys.dashboard.all, 'stats', projectId] as const,
    decisionCount: (projectId: unknown) =>
      [...queryKeys.dashboard.all, 'decisionCount', projectId] as const,
    trends: (days: unknown, projectId: unknown) =>
      [...queryKeys.dashboard.all, 'trends', days, projectId] as const,
    byActor: (scanLimit: unknown, projectId: unknown) =>
      [...queryKeys.dashboard.all, 'byActor', scanLimit, projectId] as const,
    throughput: (range: unknown, projectId: unknown) =>
      [...queryKeys.dashboard.all, 'throughput', range, projectId] as const,
    recentProjects: (projectId: unknown) =>
      [...queryKeys.dashboard.all, 'recentProjects', projectId] as const,
  },

  decisionInbox: {
    all: ['decisionInbox'] as const,
    list: (projectId: unknown, answerStatus: unknown) =>
      [...queryKeys.decisionInbox.all, 'list', projectId, answerStatus] as const,
    openCount: () => [...queryKeys.decisionInbox.all, 'openCount'] as const,
  },

  decisions: {
    all: ['decisions'] as const,
    lists: () => [...queryKeys.decisions.all, 'list'] as const,
    list: (projectId: unknown, query: unknown, status: unknown) =>
      [...queryKeys.decisions.all, 'list', projectId, query, status] as const,
    stats: (projectId: unknown) => [...queryKeys.decisions.all, 'stats', projectId] as const,
    detail: (id: unknown) => [...queryKeys.decisions.all, 'detail', id] as const,
    links: (id: unknown) => [...queryKeys.decisions.all, 'links', id] as const,
  },

  embeddings: {
    all: ['embeddings'] as const,
    datasets: (projectId?: string) => [...queryKeys.embeddings.all, 'datasets', projectId ?? 'none'] as const,
    similarity: (datasetId: string | undefined, rows: number, cols: number, projectId?: string) =>
      [...queryKeys.embeddings.all, 'similarity', projectId ?? 'none', datasetId ?? 'none', rows, cols] as const,
    projection: (
      datasetId: string | undefined,
      algorithm: string,
      sampleSize: number,
      projectId?: string,
    ) =>
      [...queryKeys.embeddings.all, 'projection', projectId ?? 'none', datasetId ?? 'none', algorithm, sampleSize] as const,
    clusters: (datasetId: string | undefined, clusterCount: number, projectId?: string) =>
      [...queryKeys.embeddings.all, 'clusters', projectId ?? 'none', datasetId ?? 'none', clusterCount] as const,
    metrics: (datasetId: string | undefined, projectId?: string) =>
      [...queryKeys.embeddings.all, 'metrics', projectId ?? 'none', datasetId ?? 'none'] as const,
    relationships: (projectId?: string) =>
      [...queryKeys.embeddings.all, 'relationships', projectId ?? 'none'] as const,
    knowledge: (projectId?: string) => [...queryKeys.embeddings.all, 'knowledge', projectId ?? 'none'] as const,
    usage: (projectId?: string) => [...queryKeys.embeddings.all, 'usage', projectId ?? 'none'] as const,
  },

  projects: {
    all: ['projects'] as const,
    lists: () => [...queryKeys.projects.all, 'list'] as const,
    list: (filters?: unknown) => [...queryKeys.projects.lists(), filters] as const,
    detail: (id: unknown) => [...queryKeys.projects.all, 'detail', id] as const,
    insights: (id: unknown) => [...queryKeys.projects.all, 'insights', id] as const,
    sessions: (id: unknown) => [...queryKeys.projects.all, 'sessions', id] as const,
    decisions: (id: unknown) => [...queryKeys.projects.all, 'decisions', id] as const,
  },

  reports: {
    all: ['reports'] as const,
    list: (projectId: unknown, source: unknown) =>
      [...queryKeys.reports.all, 'list', projectId, source] as const,
    unreadCount: () => [...queryKeys.reports.all, 'unreadCount'] as const,
  },

  resolveNav: {
    all: ['resolveNav'] as const,
    target: (id: unknown) => [...queryKeys.resolveNav.all, id] as const,
  },

  sessions: {
    all: ['sessions'] as const,
    lists: () => [...queryKeys.sessions.all, 'list'] as const,
    list: (limit: unknown, projectId: unknown, actor: unknown) =>
      [...queryKeys.sessions.all, 'list', limit, projectId, actor] as const,
    detail: (id: unknown) => [...queryKeys.sessions.all, 'detail', id] as const,
    files: (id: unknown) => [...queryKeys.sessions.all, 'files', id] as const,
    current: () => [...queryKeys.sessions.all, 'current'] as const,
    latest: () => [...queryKeys.sessions.all, 'latest'] as const,
    evidence: (taskIds: unknown) => [...queryKeys.sessions.all, 'evidence', taskIds] as const,
  },

  settings: {
    all: ['settings'] as const,
    apiTokens: () => [...queryKeys.settings.all, 'api-tokens'] as const,
  },

  tasks: {
    all: ['tasks'] as const,
    lists: () => [...queryKeys.tasks.all, 'list'] as const,
    list: (projectId: unknown, status: unknown, archived: unknown) =>
      [...queryKeys.tasks.all, 'list', projectId, status, archived] as const,
    column: (
      projectId: unknown,
      status: unknown,
      stage: unknown,
      excludeStatus: unknown,
      needsAttention: unknown,
      limit: unknown,
      // The row projection the read asked for (`card` | `full`). A card entry has no
      // walkthrough/descriptionHistory, so it must never be served to a full-view reader.
      view: unknown,
      // The server-side `search` text and the archive scope ride in the key too, so a
      // searched / archived page is never served as the plain column page (and back).
      search: unknown = null,
      archived: unknown = null,
    ) =>
      [
        ...queryKeys.tasks.all,
        'list',
        'col',
        projectId,
        status,
        stage,
        excludeStatus,
        needsAttention,
        limit,
        view,
        search,
        archived,
      ] as const,
    statsAll: () => [...queryKeys.tasks.all, 'stats'] as const,
    stats: (projectId: unknown) => [...queryKeys.tasks.all, 'stats', projectId] as const,
    leadTimeAll: () => [...queryKeys.tasks.all, 'leadTime'] as const,
    leadTime: (projectId: unknown, range: unknown) =>
      [...queryKeys.tasks.all, 'leadTime', projectId, range] as const,
    throughputAll: () => [...queryKeys.tasks.all, 'throughput'] as const,
    throughput: (projectId: unknown, range: unknown) =>
      [...queryKeys.tasks.all, 'throughput', projectId, range] as const,
    completedByActorAll: () => [...queryKeys.tasks.all, 'completedByActor'] as const,
    completedByActor: (projectId: unknown, range: unknown) =>
      [...queryKeys.tasks.all, 'completedByActor', projectId, range] as const,
    idResolve: (id: unknown) => [...queryKeys.tasks.all, 'idResolve', id] as const,
    detail: (id: unknown) => [...queryKeys.tasks.all, 'detail', id] as const,
    actorOptions: (projectId: unknown) => [...queryKeys.tasks.all, 'actorOptions', projectId] as const,
    links: (id: unknown) => [...queryKeys.tasks.all, 'links', id] as const,
  },

  treewalker: {
    all: ['treewalker'] as const,
    branchesAll: () => [...queryKeys.treewalker.all, 'branches'] as const,
    branches: (projectId: unknown, q: unknown, sinceDays: unknown) =>
      [...queryKeys.treewalker.all, 'branches', projectId, q, sinceDays] as const,
    branchesByIds: (projectId: unknown, key: unknown) =>
      [...queryKeys.treewalker.all, 'branches-by-ids', projectId, key] as const,
    trunk: (projectId: unknown) => [...queryKeys.treewalker.all, 'trunk', projectId] as const,
    thread: (anchorId: unknown, projectId: unknown) =>
      [...queryKeys.treewalker.all, 'thread', anchorId, projectId] as const,
    why: (recordId: unknown, projectId: unknown) =>
      [...queryKeys.treewalker.all, 'why', recordId, projectId] as const,
  },
} as const;

/** Every root (first key element) the factory declares, in declaration order. */
export const QUERY_KEY_ROOTS: readonly string[] = Object.values(queryKeys).map((group) => group.all[0]);
