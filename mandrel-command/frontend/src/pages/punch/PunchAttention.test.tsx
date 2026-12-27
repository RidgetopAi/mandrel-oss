/**
 * Board + detail attention rendering. Fixture shaped like on
 * 2026-11-25: verifying, merge-conflict parked, merge-actor note "WAITING ON OPERATOR…".
 * Only the parked card shows the badge + reason; the "Needs attention" filter lists
 * only it; the detail shows the banner with the latest park note.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Task } from '../../types/task';

const NOTE = 'WAITING ON OPERATOR: the branch conflicts with main — rebase it';
const mk = (id: string, title: string, over: Partial<Task> = {}): Task =>
  ({
    id,
    project_id: 'p1',
    title,
    type: 'bug',
    status: 'in_progress',
    stage: 'verifying',
    priority: 'medium',
    tags: [],
    metadata: { punch: { proofKind: 'test' } },
    created_at: '2026-11-25T00:00:00.000Z',
    updated_at: '2026-11-25T00:00:00.000Z',
    ...over,
  }) as unknown as Task;

const healthy = mk('aaaaaaaa-0000-0000-0000-000000000001', 'Healthy punch');
// an earlier change's real shape: the merge actor writes the reason as a task NOTE (metadata.noteLog),
// NOT as punch.waitNote — and an older unrelated note + a later non-park note surround it.
const parked = mk('e4d8fb9f-0000-0000-0000-000000000002', 'Parked punch', {
  tags: ['expires:2026-11-27'],
  metadata: {
    punch: { proofKind: 'test', mergeConflict: true, waitReason: 'merge-conflict' },
    noteLog: [
      { at: '2026-11-25T08:00:00.000Z', actor: 'runtime', note: 'MERGE CONFLICT: first attempt' },
      { at: '2026-11-25T10:00:00.000Z', actor: 'runtime', note: NOTE },
      { at: '2026-11-25T10:05:00.000Z', actor: 'operator', note: 'looking at it' },
    ],
  },
});

// Only `mergeConflict` is set (no waitReason) — the badge must come from that field alone.
const conflictOnly = mk('bbbbbbbb-0000-0000-0000-000000000003', 'Conflict-only punch', {
  stage: 'claimed',
  metadata: { punch: { proofKind: 'test', mergeConflict: { note: 'conflicts with main' } } },
});

const fetchOpts: Array<{ needsAttention?: boolean }> = [];

vi.mock('../../api', () => ({
  api: {
    tasks: { update: vi.fn(), list: vi.fn() },
    attachments: { list: vi.fn(), blob: vi.fn(), remove: vi.fn() },
  },
}));
vi.mock('./hooks', async (orig) => {
  const actual = await orig<typeof import('./hooks')>();
  return {
    ...actual,
    useTaskColumnPage: (_p: unknown, _s: unknown, o: { stage?: string; status?: string; needsAttention?: boolean }) => {
      fetchOpts.push(o);
      const rows = [healthy, parked, conflictOnly].filter((t) => (o.stage ? t.stage === o.stage : false));
      return { data: { tasks: rows, total: rows.length }, isLoading: false, isError: false, error: null };
    },
    useBeforeThumbnails: () => ({}),
  };
});

import { PunchBoard } from './PunchBoard';
import { PunchDetail } from './PunchDetail';

let container: HTMLDivElement;
let root: Root;

function mount(ui: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  act(() => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

const board = (attentionOnly: boolean) => (
  <PunchBoard
    projectId="p1"
    scope={'project' as never}
    enabled
    search=""
    attentionOnly={attentionOnly}
    selectedId={null}
    projectNames={{ p1: 'proj' }}
    desktop
    onSelect={() => undefined}
    onIncomplete={() => undefined}
    totalOnBoard={2}
    totalOnBoardLoading={false}
    totalOnBoardError={false}
  />
);

const cards = () => Array.from(container.querySelectorAll('button[data-stage]')) as HTMLElement[];
const cardFor = (title: string) => cards().find((c) => c.textContent?.includes(title));

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

describe('board', () => {
  it('only the parked card shows the badge and the reason text', () => {
    mount(board(false));
    expect(cards()).toHaveLength(3);
    const h = cardFor('Healthy punch')!;
    const p = cardFor('Parked punch')!;
    expect(h.querySelector('[data-testid="attention-badge"]')).toBeNull();
    expect(h.textContent).not.toContain('WAITING ON OPERATOR');
    expect(p.querySelector('[data-testid="attention-badge"]')?.textContent).toBe('Needs attention');
    expect(p.textContent).toContain(NOTE);
    const c = cardFor('Conflict-only punch')!;
    expect(c.querySelector('[data-testid="attention-badge"]')?.textContent).toBe('Needs attention');
    expect(c.textContent).toContain('conflicts with main');
  });

  it('asks the server for parked punches across the whole column when the filter is on', () => {
    fetchOpts.length = 0;
    mount(board(false));
    expect(fetchOpts.length).toBeGreaterThan(0);
    expect(fetchOpts.every((o) => !o.needsAttention)).toBe(true);
    act(() => root.unmount());
    container.remove();
    fetchOpts.length = 0;
    mount(board(true));
    expect(fetchOpts.length).toBeGreaterThan(0);
    expect(fetchOpts.every((o) => o.needsAttention === true)).toBe(true);
  });

  it('the "Needs attention" filter lists only the parked punches', () => {
    mount(board(true));
    expect(cards()).toHaveLength(2);
    expect(cards().map((c) => c.textContent).join('|')).toContain('Parked punch');
    expect(container.textContent).not.toContain('Healthy punch');
  });
});

describe('detail', () => {
  it('shows the banner with the latest park note', () => {
    mount(<PunchDetail task={parked} taskLoading={false} onClose={() => undefined} />);
    const banner = container.querySelector('[data-testid="attention-banner"]');
    expect(banner).not.toBeNull();
    expect(container.querySelector('[data-testid="attention-banner-reason"]')?.textContent).toBe(NOTE);
  });
  it('falls back to the generic text only when no park note exists', () => {
    mount(<PunchDetail task={conflictOnly} taskLoading={false} onClose={() => undefined} />);
    expect(container.querySelector('[data-testid="attention-banner-reason"]')?.textContent).toBe('conflicts with main');
  });
  it('shows no banner for a healthy punch', () => {
    mount(<PunchDetail task={healthy} taskLoading={false} onClose={() => undefined} />);
    expect(container.querySelector('[data-testid="attention-banner"]')).toBeNull();
  });
});
