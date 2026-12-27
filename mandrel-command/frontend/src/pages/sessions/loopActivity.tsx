/**
 * Loop activity on the Sessions page (an earlier decision items 1/5/6):
 * the punch a card is working, its latest loop event "· since-when", the clickable handoff
 * links in both directions, the ☁ cloud badge, and the Walkthrough critic's screenshot
 * evidence as thumbnails. The rules are PURE functions (unit-tested); the components only
 * lay them out.
 */
import { queryKeys } from '../../lib/queryKeys';
import React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Badge, Code, Text } from '../../components/ui';
import { api } from '../../api';
import { AuthedImage } from '../punch/AuthedImage';
import type { LoopActivity } from '../../types/session';
import type { TaskAttachment } from '../../types/attachment';
import { LOOP_ACTIVITY_CONFIG as CFG, isAttributed } from './config';
import { ageLabel } from './parts';
import type { SessionListRow } from './hooks';
import styles from './Sessions.module.css';

/** ☁ rule: the session's title or goal carries the cloud marker. */
export function isCloudSession(row: Pick<SessionListRow, 'title' | 'session_goal'>): boolean {
  const marker = CFG.cloudMarker.toLowerCase();
  return [row.title, row.session_goal].some((t) => typeof t === 'string' && t.toLowerCase().includes(marker));
}

/** The punch a card is working: id8 + title. */
export interface CardPunch {
  id8: string;
  title: string | null;
}

/**
 * Punch rule: the newest loop event that names a task wins (id8 + the task's title);
 * otherwise an id8 found in the run session's own title; otherwise nothing is claimed.
 */
export function punchOf(row: SessionListRow): CardPunch | null {
  const a = row.punch_activity ?? (row.latest_activity?.task_id ? row.latest_activity : null);
  if (a?.task_id) return { id8: a.task_id.slice(0, 8), title: a.task_title };
  const m = row.title ? CFG.titlePunchIdPattern.exec(row.title) : null;
  return m ? { id8: m[1], title: row.title ?? null } : null;
}

/** "merge gate running · 31m" — the detail (or the kind's wording) and since-when. */
export function activityText(a: LoopActivity): string {
  const what = a.detail?.trim() || CFG.kindLabels[a.kind] || a.kind;
  return `${what} · ${ageLabel(a.occurred_at)}`;
}

/** The displayable name of the session a link points at: its actor, else its title, else id8. */
export function linkTargetName(a: LoopActivity): string | null {
  if (!a.to_session_id) return null;
  const s = a.to_session;
  if (s && isAttributed(s.actor)) return s.actor as string;
  if (s?.title) return s.title;
  return a.to_session_id.slice(0, 8);
}

/** The link's wording + its target. null when the event declares no link. */
export function handoffLink(a: LoopActivity): { text: string; to: string } | null {
  if (!a.to_session_id) return null;
  const w = CFG.linkWording[a.kind] ?? CFG.linkWordingDefault;
  return { text: `${w.arrow} ${w.verb} ${linkTargetName(a)} ${CFG.linkGlyph}`, to: `/sessions/${a.to_session_id}` };
}

/** "recorded by picker for worker" — only for an event written on someone's behalf. */
export function onBehalfOfLabel(a: LoopActivity): string | null {
  if (!a.on_behalf_of) return null;
  return `recorded by ${a.recorded_by ?? 'the loop'} for ${a.on_behalf_of}`;
}

export const HandoffLink: React.FC<{ activity: LoopActivity }> = ({ activity }) => {
  const link = handoffLink(activity);
  if (!link) return null;
  return (
    <Link to={link.to} className={styles.handoffLink} data-testid="handoff-link">
      {link.text}
    </Link>
  );
};

export const PunchChip: React.FC<{ punch: CardPunch }> = ({ punch }) => (
  <span className={styles.punchChip} data-testid="punch-chip">
    <Code>{punch.id8}</Code>
    {punch.title && <span className={styles.punchTitle}>{punch.title}</span>}
  </span>
);

export const CloudBadge: React.FC = () => (
  <span className={styles.cloudBadge} role="img" aria-label={CFG.cloudBadgeLabel} title={CFG.cloudBadgeLabel} data-testid="cloud-badge">
    {CFG.cloudBadge}
  </span>
);

/**
 * The events whose handoff links a card shows, both ways: the newest inbound ("← assigned by")
 * and the newest outbound ("→ handed to"), plus the latest event when it carries a link of its
 * own. De-duplicated by activity id, inbound first.
 */
export function cardLinkActivities(row: SessionListRow): LoopActivity[] {
  const seen = new Set<number>();
  return [row.inbound_link_activity, row.outbound_link_activity, row.latest_activity].filter(
    (a): a is LoopActivity => Boolean(a?.to_session_id) && !seen.has((a as LoopActivity).id) && Boolean(seen.add((a as LoopActivity).id))
  );
}

/**
 * The strip under a card's header: punch · latest activity · its handoff link. Renders nothing
 * when the session has no loop activity and no punch to show.
 */
export const CardLoopLine: React.FC<{ row: SessionListRow }> = ({ row }) => {
  const punch = punchOf(row);
  const latest = row.latest_activity ?? null;
  if (!punch && !latest) return null;
  const behalf = latest ? onBehalfOfLabel(latest) : null;
  const links = cardLinkActivities(row);
  return (
    <div className={styles.loopLine} data-testid="card-loop-line">
      {punch && <PunchChip punch={punch} />}
      {latest && (
        <span className={styles.latestActivity} data-testid="latest-activity">
          {activityText(latest)}
        </span>
      )}
      {links.map((l) => (
        <HandoffLink key={l.id} activity={l} />
      ))}
      {behalf && <span className={styles.behalf}>{behalf}</span>}
    </div>
  );
};

/** Distinct punch task ids across a session's loop events. */
export function taskIdsOf(activities: LoopActivity[]): string[] {
  return Array.from(new Set(activities.map((a) => a.task_id).filter((t): t is string => Boolean(t)))).sort();
}

/** Only the Walkthrough critic's image evidence (not the "before" photos, not text files). */
export function evidenceImages(attachments: TaskAttachment[]): TaskAttachment[] {
  return attachments.filter((a) => a.kind === CFG.evidenceKind && a.mime.startsWith('image/'));
}

function useEvidence(taskIds: string[]) {
  return useQuery<TaskAttachment[]>({
    queryKey: queryKeys.sessions.evidence(taskIds),
    enabled: taskIds.length > 0,
    queryFn: async () => evidenceImages(await api.attachments.listForTasks(taskIds)),
    staleTime: CFG.evidenceStaleMs,
  });
}

/** Screenshot evidence thumbnails; each opens full size. Renders nothing when there is none. */
export const EvidenceThumbs: React.FC<{ activities: LoopActivity[] }> = ({ activities }) => {
  const { data, isLoading, isError } = useEvidence(taskIdsOf(activities));
  if (isLoading) return null;
  if (isError) {
    return (
      <Text variant="body" tone="faint" role="alert">
        Couldn&apos;t load the evidence images.
      </Text>
    );
  }
  if (!data || data.length === 0) return null;
  return (
    <div className={styles.evidence} data-testid="evidence">
      <div className={styles.evidenceHead}>Evidence · {data.length}</div>
      <ul className={styles.evidenceGrid}>
        {data.map((a) => (
          <li key={a.id} className={styles.evidenceItem}>
            <AuthedImage attachmentId={a.id} alt={a.filename} className={styles.evidenceImg} openOnClick />
            <span className={styles.evidenceName} title={a.filename}>
              {a.filename}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
};

/** A session's loop events (handoff links both ways, on-behalf-of labels) + its evidence. */
export const LoopActivityPanel: React.FC<{ activities: LoopActivity[] | undefined }> = ({ activities }) => {
  const list = activities ?? [];
  if (list.length === 0) {
    return (
      <Text variant="body" tone="faint">
        No loop handoffs or events recorded on this session.
      </Text>
    );
  }
  return (
    <div className={styles.loopPanel}>
      <ul className={styles.loopList}>
        {list.map((a) => {
          const behalf = onBehalfOfLabel(a);
          return (
            <li key={a.id} className={styles.loopItem} data-testid="loop-activity">
              <Badge variant="teal">{a.kind}</Badge>
              <span className={styles.latestActivity}>{activityText(a)}</span>
              {a.task_id && <PunchChip punch={{ id8: a.task_id.slice(0, 8), title: a.task_title }} />}
              <HandoffLink activity={a} />
              {behalf && <span className={styles.behalf}>{behalf}</span>}
            </li>
          );
        })}
      </ul>
      <EvidenceThumbs activities={list} />
    </div>
  );
};
