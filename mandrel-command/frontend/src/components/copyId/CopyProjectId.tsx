/**
 * CopyProjectId — shows a project's id with a one-click copy button.
 *
 *  - `variant="short"` (cards): monospace id8, full UUID in the title/tooltip.
 *  - `variant="full"`  (detail): the full UUID plus a label explaining what it is for.
 *
 * The button ALWAYS copies the FULL id (never the id8). It is a real <button>, so Enter /
 * Space work; it carries an accessible name; and "Copied" feedback is rendered visibly
 * and announced via a polite live region. Stops click/key propagation so it is safe to
 * place inside a clickable card region.
 */
import React from 'react';
import { COPY_ID_CONFIG, shortId } from './config';
import styles from './CopyProjectId.module.css';

export interface CopyProjectIdProps {
  /** The full project UUID, straight from the API. */
  id: string;
  variant: 'short' | 'full';
  /** Project name — used only to make the button's accessible name specific. */
  projectName?: string;
}

type CopyState = 'idle' | 'copied' | 'failed';

export const CopyProjectId: React.FC<CopyProjectIdProps> = ({ id, variant, projectName }) => {
  const [state, setState] = React.useState<CopyState>('idle');
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    let next: CopyState = 'copied';
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(id);
    } catch {
      next = 'failed';
    }
    setState(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), COPY_ID_CONFIG.feedbackMs);
  };

  const { labels } = COPY_ID_CONFIG;
  const what = projectName ? `project ID of ${projectName}` : 'project ID';

  return (
    <div className={variant === 'full' ? styles.rowFull : styles.rowShort}>
      {variant === 'full' && (
        <span className={styles.label}>
          {COPY_ID_CONFIG.detailLabel}
          <span className={styles.hint}>: {COPY_ID_CONFIG.detailHint}</span>
        </span>
      )}
      <code className={styles.id} title={id} data-testid="project-id">
        {variant === 'full' ? id : shortId(id)}
      </code>
      <button
        type="button"
        className={styles.btn}
        onClick={copy}
        onKeyDown={(e) => e.stopPropagation()}
        aria-label={`Copy ${what}`}
      >
        {labels[state === 'idle' ? 'idle' : state]}
      </button>
      <span className={styles.live} role="status" aria-live="polite">
        {state === 'copied' ? `${labels.copied}: ${what}` : ''}
      </span>
    </div>
  );
};

export default CopyProjectId;
