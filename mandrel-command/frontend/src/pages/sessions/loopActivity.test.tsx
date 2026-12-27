/**
 * Sessions live 4/4: the punch, the latest loop activity "· since-when", the
 * clickable handoff links both ways, the on-behalf-of label, the ☁ badge rule, the LOST card's
 * non-green leading dot, and the Walkthrough evidence thumbnails (click → full size).
 *
 * Handoff link TARGETS are asserted as full uuids — an id8 or the card's own id fails.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mockDetail = vi.fn();
vi.mock('./hooks', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./hooks');
  return {
    ...actual,
    useSessionDetail: (...a: unknown[]) => mockDetail(...a),
  };
});
const listForTasks = vi.fn();
const blob = vi.fn();
vi.mock('../../api', () => ({
  api: { attachments: { listForTasks: (...a: unknown[]) => listForTasks(...a), blob: (...a: unknown[]) => blob(...a) } },
}));
const openAuthed = vi.fn();
vi.mock('../punch/openAuthedAttachment', () => ({ openAuthedAttachment: (...a: unknown[]) => openAuthed(...a), default: vi.fn() }));
vi.mock('../../hooks/useAuthedImage', () => ({
  useAuthedImage: (id: string) => ({ src: `blob:thumb-${id}`, loading: false, error: null }),
}));

import StreamCard from './StreamCard';
import {
  isCloudSession,
  punchOf,
  handoffLink,
  onBehalfOfLabel,
  activityText,
  LoopActivityPanel,
} from './loopActivity';
import { deriveStatus } from './parts';
import type { SessionListRow } from './hooks';
import type { LoopActivity } from '../../types/session';

const PICKER = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const WALK = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const WORKER = 'cccccccc-3333-4333-8333-cccccccccccc';
const TASK = 'b67d0e42-371b-4b46-879d-3c8c80bbc4bb';
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const act1 = (over: Partial<LoopActivity>): LoopActivity => ({
  id: 1,
  session_id: WORKER,
  kind: 'note',
  occurred_at: minutesAgo(31),
  detail: null,
  task_id: null,
  task_title: null,
  on_behalf_of: null,
  recorded_by: null,
  to_session_id: null,
  to_session: null,
  ...over,
});
const row = (over: Partial<SessionListRow>): SessionListRow => ({
  id: WORKER,
  project_name: 'Proj',
  title: 'worker run',
  started_at: minutesAgo(90),
  liveness: 'live',
  last_heartbeat_at: minutesAgo(1),
  last_activity_at: minutesAgo(1),
  ...over,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mockDetail.mockReturnValue({ data: undefined, isLoading: false, isError: false, error: null });
  listForTasks.mockReset();
  openAuthed.mockReset();
  openAuthed.mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const mount = async (node: React.ReactElement) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>{node}</MemoryRouter>
      </QueryClientProvider>
    );
  });
};
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const card = (r: SessionListRow) => mount(<StreamCard row={r} status={deriveStatus(r)} />);
const text = () => (container.textContent ?? '').replace(/\s+/g, ' ');

describe('handoff links', () => {
  it('"assigned" points BACK: ← assigned by <actor> ↗ → /sessions/<full toSessionId>', async () => {
    await card(
      row({
        latest_activity: act1({ kind: 'assigned', to_session_id: PICKER, to_session: { id: PICKER, title: 'picker run', actor: 'picker', display_id: null } }),
      })
    );
    const a = container.querySelector('a[data-testid="handoff-link"]') as HTMLAnchorElement;
    expect(a.textContent).toBe('← assigned by picker ↗');
    expect(a.getAttribute('href')).toBe(`/sessions/${PICKER}`);
  });
  it('any other kind points FORWARD: → handed to <name> ↗, falling back to title then id8', () => {
    const base = { kind: 'built', to_session_id: WALK };
    expect(handoffLink(act1({ ...base, to_session: { id: WALK, title: 'walkthrough-b67d0e42-r1', actor: null, display_id: null } }))).toEqual({
      text: '→ handed to walkthrough-b67d0e42-r1 ↗',
      to: `/sessions/${WALK}`,
    });
    expect(handoffLink(act1({ ...base, to_session: { id: WALK, title: null, actor: 'anonymous', display_id: null } }))?.text).toBe('→ handed to bbbbbbbb ↗');
    expect(handoffLink(act1({ kind: 'received', to_session_id: PICKER }))?.text).toBe('← received from aaaaaaaa ↗');
  });
  it('a card shows BOTH directions: the inbound link and the outbound link, each to its own session', async () => {
    const inbound = act1({ id: 11, kind: 'assigned', to_session_id: PICKER, to_session: { id: PICKER, title: null, actor: 'picker', display_id: null } });
    const outbound = act1({ id: 12, kind: 'built', to_session_id: WALK, to_session: { id: WALK, title: null, actor: 'walkthrough', display_id: null } });
    await card(row({ latest_activity: outbound, inbound_link_activity: inbound, outbound_link_activity: outbound }));
    const links = Array.from(container.querySelectorAll('a[data-testid="handoff-link"]')) as HTMLAnchorElement[];
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['← assigned by picker ↗', `/sessions/${PICKER}`],
      ['→ handed to walkthrough ↗', `/sessions/${WALK}`],
    ]);
  });
  it('no toSessionId → no link', async () => {
    expect(handoffLink(act1({ kind: 'note' }))).toBeNull();
    await card(row({ latest_activity: act1({ kind: 'note', detail: 'x' }) }));
    expect(container.querySelector('a[data-testid="handoff-link"]')).toBeNull();
  });
});

describe('labels', () => {
  it('onBehalfOf: "recorded by picker for <actor>", only when written on someone\'s behalf', () => {
    expect(onBehalfOfLabel(act1({ on_behalf_of: 'worker', recorded_by: 'picker' }))).toBe('recorded by picker for worker');
    expect(onBehalfOfLabel(act1({}))).toBeNull();
  });
  it('latest activity reads "<detail> · <since-when>"', async () => {
    expect(activityText(act1({ detail: 'merge gate running' }))).toBe('merge gate running · 31m');
    expect(activityText(act1({ kind: 'merged' }))).toBe('merged · 31m');
    await card(row({ latest_activity: act1({ detail: 'merge gate running', on_behalf_of: 'worker', recorded_by: 'picker' }) }));
    expect(text()).toContain('merge gate running · 31m');
    expect(text()).toContain('recorded by picker for worker');
  });
  it('punch: id8 + task title from the activity; an id8 in the session title is the fallback', async () => {
    expect(punchOf(row({ punch_activity: act1({ task_id: TASK, task_title: 'Sessions live 4/4' }) }))).toEqual({ id8: 'b67d0e42', title: 'Sessions live 4/4' });
    expect(punchOf(row({ title: 'lane-b67d0e42-r1' }))).toEqual({ id8: 'b67d0e42', title: 'lane-b67d0e42-r1' });
    expect(punchOf(row({ title: 'plain' }))).toBeNull();
    await card(row({ punch_activity: act1({ task_id: TASK, task_title: 'Sessions live 4/4' }), latest_activity: act1({}) }));
    expect(container.querySelector('[data-testid="punch-chip"]')?.textContent).toContain('b67d0e42Sessions live 4/4');
  });
});

describe('☁ badge rule', () => {
  it('shows when the title OR the goal carries "☁ cloud", case-insensitively', () => {
    expect(isCloudSession({ title: 'lane ☁ cloud b67d0e42' })).toBe(true);
    expect(isCloudSession({ title: 'x', session_goal: 'run in ☁ Cloud' })).toBe(true);
    expect(isCloudSession({ title: 'plain cloud talk', session_goal: 'cloudy' })).toBe(false);
  });
  it('renders on the card only for a cloud session', async () => {
    await card(row({ title: '☁ cloud worker' }));
    expect(container.querySelector('[data-testid="cloud-badge"]')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await card(row({ title: 'local worker' }));
    expect(container.querySelector('[data-testid="cloud-badge"]')).toBeNull();
  });
});

describe('leading status dot', () => {
  it('a LOST card\'s dot is the lost (non-green) one; a live card\'s is the green one', async () => {
    await card(row({ liveness: 'lost', last_heartbeat_at: minutesAgo(12) }));
    const dot = container.querySelector('[data-status-dot]') as HTMLElement;
    expect(dot.getAttribute('data-status-dot')).toBe('lost');
    expect(dot.className).toMatch(/statusDotLost/);
    expect(dot.className).not.toMatch(/statusDotLive/);
    act(() => root.unmount());
    root = createRoot(container);
    await card(row({}));
    expect((container.querySelector('[data-status-dot]') as HTMLElement).className).toMatch(/statusDotLive/);
  });
});

describe('evidence thumbnails', () => {
  const att = (id: string, kind: string, mime = 'image/png') => ({ id, taskId: TASK, kind, filename: `${id}.png`, mime, byteSize: 1, createdAt: minutesAgo(1), url: '' });
  it('renders the critic\'s evidence images (not "before", not non-images) and a click opens full size', async () => {
    listForTasks.mockResolvedValue([att('ev1', 'evidence'), att('b1', 'before'), att('ev2', 'evidence', 'text/plain'), att('ev3', 'evidence')]);
    await mount(<LoopActivityPanel activities={[act1({ kind: 'walk_pass', task_id: TASK, task_title: 'T' })]} />);
    await flush();
    expect(listForTasks).toHaveBeenCalledWith([TASK]);
    const imgs = Array.from(container.querySelectorAll('[data-testid="evidence"] img')) as HTMLImageElement[];
    expect(imgs.map((i) => i.alt)).toEqual(['ev1.png', 'ev3.png']);
    act(() => imgs[1].click());
    expect(openAuthed).toHaveBeenCalledWith('ev3');
  });
  it('no evidence → no section; no task ids → no request', async () => {
    listForTasks.mockResolvedValue([att('b1', 'before')]);
    await mount(<LoopActivityPanel activities={[act1({ task_id: TASK })]} />);
    await flush();
    expect(container.querySelector('[data-testid="evidence"]')).toBeNull();
    listForTasks.mockClear();
    act(() => root.unmount());
    root = createRoot(container);
    await mount(<LoopActivityPanel activities={[act1({})]} />);
    expect(listForTasks).not.toHaveBeenCalled();
  });
});
