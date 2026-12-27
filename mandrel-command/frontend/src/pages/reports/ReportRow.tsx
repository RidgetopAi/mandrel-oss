import React from 'react';
import { Text } from '../../components/ui';
import { formatRelative } from '../../utils/datetime';
import type { Context } from '../../types/context';
import { isUnread, reportSource, reportTitle } from './reportFields';
import styles from './Reports.module.css';

export interface ReportRowProps {
  report: Context;
  selected: boolean;
  onOpen: (report: Context) => void;
}

export const ReportRow: React.FC<ReportRowProps> = ({ report, selected, onOpen }) => {
  const unread = isUnread(report);
  const source = reportSource(report);
  return (
    <button
      type="button"
      className={styles.row}
      data-testid={`report-row-${report.id}`}
      data-selected={selected}
      onClick={() => onOpen(report)}
    >
      <span className={styles.dotSlot} aria-hidden={!unread}>
        {unread ? (
          <span className={styles.dot} data-testid="report-unread-dot" aria-label="Unread" role="img" />
        ) : null}
      </span>
      <span className={styles.rowBody}>
        <Text variant="body" className={unread ? styles.titleUnread : undefined}>
          {reportTitle(report)}
        </Text>
        <Text variant="data" tone="faint">
          {source ? `${source} · ` : ''}
          {formatRelative(report.created_at)}
        </Text>
      </span>
    </button>
  );
};
