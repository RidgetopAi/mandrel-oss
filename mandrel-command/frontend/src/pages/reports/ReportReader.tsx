import React from 'react';
import { Text } from '../../components/ui';
import MarkdownContent from '../../components/common/MarkdownContent';
import type { Context } from '../../types/context';
import { reportLinks, reportTitle } from './reportFields';
import styles from './Reports.module.css';

/**
 * The reader. Report content is UNTRUSTED (agent-authored) and goes ONLY through
 * <MarkdownContent> — never dangerouslySetInnerHTML. metadata.links render as
 * external links (http/https only, noopener).
 */
export const ReportReader: React.FC<{ report: Context }> = ({ report }) => {
  const links = reportLinks(report);
  return (
    <article className={styles.reader} data-testid="report-reader">
      <Text variant="title" as="h3">
        {reportTitle(report)}
      </Text>
      <MarkdownContent content={report.content} />
      {links.length > 0 ? (
        <ul className={styles.links} data-testid="report-links">
          {links.map((l) => (
            <li key={l.url}>
              <a href={l.url} target="_blank" rel="noopener noreferrer">
                {l.label}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
};
