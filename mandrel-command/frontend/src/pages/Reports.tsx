/**
 * Reports — agent-sent reports (`context_store`, type `report`), newest first, with a
 * source filter, an unread dot, and a safe Markdown reader. Opening an unread report
 * stamps `metadata.readAt` once (shared read state, not per-user).
 */
import React from 'react';
import { Alert, Button, Empty, Heading, Select, Spinner, Text } from '../components/ui';
import { usePageProject } from '../hooks/usePageProject';
import { apiErrorMessage } from '../api/request';
import type { Context } from '../types/context';
import { REPORTS_CONFIG } from './reports/config';
import { useMarkReportRead, useReportsList } from './reports/hooks';
import { isUnread, reportSource } from './reports/reportFields';
import { ReportRow } from './reports/ReportRow';
import { ReportReader } from './reports/ReportReader';
import styles from './reports/Reports.module.css';

const Reports: React.FC = () => {
  const project = usePageProject();
  const [source, setSource] = React.useState<string>(REPORTS_CONFIG.allSourcesValue);
  const [openId, setOpenId] = React.useState<string | null>(null);
  // Ids already stamped this session: a refetch must never re-fire the write.
  const stamped = React.useRef<Set<string>>(new Set());

  const list = useReportsList({
    projectId: project.projectId,
    scope: project.scope,
    source,
    enabled: project.ready,
  });
  const markRead = useMarkReportRead(project.scope);

  const sourceOptions = React.useMemo(() => {
    const seen = new Set<string>(REPORTS_CONFIG.knownSources);
    list.reports.forEach((r) => {
      const s = reportSource(r);
      if (s) seen.add(s);
    });
    if (source) seen.add(source);
    return [
      { value: REPORTS_CONFIG.allSourcesValue, label: REPORTS_CONFIG.allSourcesLabel },
      ...Array.from(seen).map((s) => ({ value: s, label: s })),
    ];
  }, [list.reports, source]);

  const handleOpen = React.useCallback(
    (report: Context) => {
      setOpenId(report.id);
      if (isUnread(report) && !stamped.current.has(report.id)) {
        stamped.current.add(report.id);
        markRead.mutate(report.id, { onError: () => stamped.current.delete(report.id) });
      }
    },
    [markRead],
  );

  const opened = list.reports.find((r) => r.id === openId) ?? null;

  return (
    <div className={styles.page}>
      <header className={styles.head}>
        <div className={styles.headRow}>
          <Heading level={2} variant="display">
            Reports
          </Heading>
          <Text variant="data" tone="faintest">
            {project.projectName ? `for ${project.projectName}` : ''}
          </Text>
        </div>
        <Select
          aria-label="Source"
          options={sourceOptions}
          value={source}
          onChange={(v) => {
            setSource(v);
            setOpenId(null);
          }}
        />
      </header>

      {!project.ready && !project.loading ? (
        <Empty title="No project selected" description="Pick a project from the topbar to see its reports." />
      ) : list.isLoading ? (
        <Spinner />
      ) : list.isError ? (
        <Alert variant="error" title="Couldn't load reports">
          {apiErrorMessage(list.error, 'Failed to load reports.')}
        </Alert>
      ) : list.reports.length === 0 ? (
        <Empty
          title="No reports yet"
          description={`An agent sends a report with the context tool, action store, type ${REPORTS_CONFIG.contextType}.`}
        />
      ) : (
        <div className={styles.split}>
          <div className={styles.list} data-testid="reports-list">
            {list.reports.map((r) => (
              <ReportRow key={r.id} report={r} selected={r.id === openId} onOpen={handleOpen} />
            ))}
            {list.hasNextPage ? (
              <Button
                variant="ghost"
                onClick={() => list.fetchNextPage()}
                disabled={list.isFetchingNextPage}
              >
                Load more
              </Button>
            ) : null}
          </div>
          <div className={styles.pane}>
            {opened ? (
              <ReportReader report={opened} />
            ) : (
              <Text variant="body" tone="faint">
                Select a report to read it.
              </Text>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default Reports;
