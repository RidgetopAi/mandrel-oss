/**
 * Reports configuration — the tunables for the Reports screen and its nav badge
 * (configs, not hardcoded literals). Mirrors `pages/decisionInbox/config.ts`.
 */
export const REPORTS_CONFIG = {
  /** The context type a report is stored as (`context_store` type). */
  contextType: 'report',
  /** Rows per page. */
  pageSize: 25,
  /** Newest first. */
  sortBy: 'created_at',
  sortOrder: 'desc',
  /** Sources always offered in the filter; sources seen in loaded rows are added too. */
  knownSources: ['digest'],
  /** Select value meaning "no source filter". */
  allSourcesValue: '',
  allSourcesLabel: 'All sources',
  /** Shown when a report has neither metadata.title nor a usable first content line. */
  untitledLabel: 'Untitled report',
  /** react-query staleTime for the list. */
  staleTimeMs: 1000 * 30,
  /** react-query staleTime + refetch interval for the nav badge's unread count. */
  badgeStaleTimeMs: 1000 * 60,
  badgeRefetchIntervalMs: 1000 * 60,
} as const;
