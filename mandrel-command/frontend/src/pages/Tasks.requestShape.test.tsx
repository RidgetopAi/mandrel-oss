/**
 * Tasks page — REQUEST SHAPE. The page must never read the whole project: the OpsBar, the
 * List view and Analytics each read only what they show, server-side, in the card view,
 * with real totals and a visible `X of Y` instead of silently dropping rows. The mock is the
 * TRANSPORT (`api.tasks.list`), so every assertion is about what actually goes on the wire.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

vi.mock('../api', () => ({
  api: {
    tasks: {
      list: vi.fn(),
      stats: vi.fn(),
      get: vi.fn(),
      links: vi.fn(),
      update: vi.fn(),
      leadTime: vi.fn(),
      throughput: vi.fn(),
      completedByActor: vi.fn(),
    },
    projects: { list: vi.fn() },
  },
}));

/**
 * PAGE PROJECT. The page owns its project now — there is no global
 * selector to follow. These render tests need SOME concrete project so the reads are
 * enabled (`scope()` throws rather than silently sending unscoped), so a single fixture
 * project is provided and is BOTH the user's default and the only selectable one. The
 * dedicated scoping cases — page project vs ambient default, `?project=`, the mutation
 * probes — live in Tasks.scope.test.tsx, deliberately not duplicated here.
 */
const TEST_PROJECT = { id: 'f0f0f0f0-1111-4111-8111-f0f0f0f0f0f0', name: 'Test Project' };

vi.mock('../contexts/ProjectContext', () => ({
  useProjectContext: () => ({ setSelectedProjectId: () => undefined,
    currentProject: null,
    allProjects: [TEST_PROJECT],
    loading: false,
  }),
  useEffectiveProjectId: () => TEST_PROJECT.id,
}));
vi.mock('../hooks/useSettings', () => ({
  useSettings: () => ({ defaultProjectId: TEST_PROJECT.id }),
}));

import Tasks from './Tasks';
import { api } from '../api';

const mockApi = api as unknown as {
  tasks: {
    list: ReturnType<typeof vi.fn>;
    stats: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    links: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    leadTime: ReturnType<typeof vi.fn>;
    throughput: ReturnType<typeof vi.fn>;
    completedByActor: ReturnType<typeof vi.fn>;
  };
  projects: { list: ReturnType<typeof vi.fn> };
};


import fs from 'node:fs';
import path from 'node:path';
import { TASKS_CONFIG, STATUS_COLUMNS, OPEN_STATUSES } from './tasks/config';

const NOW = new Date().toISOString();
const STATS = {
  total: 2228,
  by_status: { todo: 100, in_progress: 3, blocked: 2, completed: 2100, cancelled: 23 },
  by_priority: {},
  by_type: {},
  completion_rate: 94,
};

function mk(i: number, over: Record<string, unknown> = {}) {
  return {
    id: `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`,
    project_id: TEST_PROJECT.id,
    title: `Row ${i}`,
    type: 'feature',
    status: 'completed',
    priority: 'low',
    tags: [],
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

type Params = Record<string, unknown>;
const lists = () => mockApi.tasks.list.mock.calls.map(([p]) => (p ?? {}) as Params);

/** A server stand-in: paged by `limit`, honours `status`, `search`; `listTotal` for the unfiltered List read. */
let listTotal = 2228;
let searchRows: unknown[] = [];
function setHappy() {
  mockApi.tasks.list.mockImplementation((p: Params = {}) => {
    if (p.search) return Promise.resolve({ tasks: searchRows, total: searchRows.length });
    if (p.status === 'in_progress' && p.limit === TASKS_CONFIG.opsBarLimit) {
      const r = [mk(901, { status: 'in_progress', title: 'Ops only row', assigned_to: 'builder' })];
      return Promise.resolve({ tasks: r, total: r.length });
    }
    if (p.status === 'in_progress') {
      const r = [mk(900, { status: 'in_progress', title: 'Building one', assigned_to: 'builder' })];
      return Promise.resolve({ tasks: r, total: r.length });
    }
    if (p.status) return Promise.resolve({ tasks: [], total: 0 });
    const n = Math.min(Number(p.limit), listTotal);
    return Promise.resolve({ tasks: Array.from({ length: n }, (_, i) => mk(i + 1)), total: listTotal });
  });
  mockApi.tasks.stats.mockResolvedValue(STATS);
  mockApi.tasks.get.mockResolvedValue(mk(900));
  mockApi.tasks.links.mockResolvedValue([]);
  mockApi.tasks.update.mockResolvedValue(mk(900));
  mockApi.tasks.leadTime.mockResolvedValue({
    distribution: [],
    stats: { totalTasks: 0, averageLeadTime: 0, medianLeadTime: 0, p90LeadTime: 0 },
  });
  mockApi.tasks.throughput.mockResolvedValue([]);
  mockApi.tasks.completedByActor.mockResolvedValue([]);
  mockApi.projects.list.mockResolvedValue([{ id: 'p-other', name: 'other-project' }]);
}

let container: HTMLDivElement;
let root: Root;

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/tasks']}>
          <Routes>
            <Route path="/tasks" element={<Tasks />} />
            <Route path="/tasks/:id" element={<Tasks />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

async function settle(ms = 0) {
  for (let i = 0; i < 6; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, ms));
    });
  }
}

async function clickView(label: string) {
  const group = container.querySelector('[aria-label="View"]');
  const btn = (Array.from(group?.querySelectorAll('button') ?? []) as HTMLButtonElement[]).find((b) =>
    (b.textContent ?? '').includes(label),
  );
  await act(async () => {
    btn!.click();
  });
  await settle();
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  listTotal = 2228;
  searchRows = [];
  setHappy();
});
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

const boardColumnRead = (p: Params) =>
  p.view === undefined &&
  STATUS_COLUMNS.some((c) => c.status === p.status) &&
  p.limit === TASKS_CONFIG.colCardCap;

describe('Tasks page — request shape (Board → List → Analytics)', () => {
  it('never reads the whole project; every non-Board read is card view', async () => {
    await mount();
    await settle();
    await clickView('List');
    await clickView('Analytics');
    const calls = lists();
    expect(calls.length).toBeGreaterThan(0);
    for (const p of calls) {
      const filtered = p.status !== undefined || p.stage !== undefined || p.search !== undefined;
      const listPage = !filtered && p.view === 'card' && Number(p.limit) <= TASKS_CONFIG.listPageSize;
      expect(filtered || listPage, JSON.stringify(p)).toBe(true);
      expect(p.view === 'card' || boardColumnRead(p), JSON.stringify(p)).toBe(true);
    }
  });

  it('Tasks.tsx neither imports nor calls useTaskList', () => {
    const file = fs.readFileSync(path.resolve(__dirname, 'Tasks.tsx'), 'utf8');
    expect(file.match(/useTaskList/g)).toBeNull();
  });

  it('first paint of the Board is bounded by the column page sizes + the OpsBar page size', async () => {
    await mount();
    await settle();
    const bound = STATUS_COLUMNS.length * TASKS_CONFIG.colCardCap + TASKS_CONFIG.opsBarLimit;
    const calls = lists();
    const asked = calls.reduce((n, p) => n + Number(p.limit), 0);
    expect(asked).toBeLessThanOrEqual(bound);
    for (const p of calls) expect(p.view === 'card' || boardColumnRead(p)).toBe(true);
    // No List / Analytics read has been triggered yet.
    expect(calls.some((p) => p.view === 'card' && p.status === undefined)).toBe(false);
    expect(calls.some((p) => p.limit === TASKS_CONFIG.analyticsOpenLimit)).toBe(false);
  });
});

describe('Tasks List view — no silent truncation', () => {
  it('shows `60 of 2,228`, loads more by appending, and hides Load more when complete', async () => {
    await mount();
    await settle();
    await clickView('List');
    const rows = () => container.querySelectorAll('[role="listbox"] button').length;
    expect(container.querySelector('[data-testid="list-count"]')?.textContent).toBe('60 of 2,228');
    expect(rows()).toBe(60);
    const before = lists().length;
    const more = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Load more');
    expect(more).toBeTruthy();
    await act(async () => {
      more!.click();
    });
    await settle();
    expect(lists().length).toBe(before + 1);
    expect(rows()).toBe(120);
    expect(container.querySelector('[data-testid="list-count"]')?.textContent).toBe('120 of 2,228');
  });

  it('renders no Load more when total equals the rows shown', async () => {
    listTotal = 60;
    await mount();
    await settle();
    await clickView('List');
    expect(container.querySelector('[data-testid="list-count"]')?.textContent).toBe('60 of 60');
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Load more')).toBe(false);
  });
});

describe('Tasks List view — server-side search', () => {
  it('sends the typed text as `search` and renders exactly that read’s rows', async () => {
    searchRows = [mk(9100, { title: 'Only the search read has me' })];
    await mount();
    await settle();
    await clickView('List');
    expect(container.textContent).not.toContain('Only the search read has me');
    const input = container.querySelector('input[aria-label="Search tasks"]') as HTMLInputElement;
    await act(async () => {
      typeInto(input, 'needle');
    });
    await settle(TASKS_CONFIG.searchDebounceMs + 50);
    expect(lists().some((p) => p.search === 'needle')).toBe(true);
    const listbox = container.querySelector('[role="listbox"][aria-label="Tasks"]');
    expect(listbox?.textContent).toContain('Only the search read has me');
    expect(listbox?.querySelectorAll('button').length).toBe(1);
  });
});

describe('Tasks OpsBar + Analytics — server-side reads', () => {
  it('OpsBar renders the status=in_progress read; Analytics reads exactly the open statuses, only when selected', async () => {
    await mount();
    await settle();
    const head = Array.from(container.querySelectorAll('div')).find((d) => d.textContent?.trim() === 'Building now');
    const panel = head?.parentElement as HTMLElement;
    expect(panel).toBeTruthy();
    // The OpsBar's own read (limit opsBarLimit) returns a row the Board column read never does.
    expect(panel.textContent).toContain('Ops only row');
    expect(lists().some((p) => p.status === 'in_progress' && p.view === 'card' && p.limit === TASKS_CONFIG.opsBarLimit)).toBe(true);
    expect(lists().some((p) => p.limit === TASKS_CONFIG.analyticsOpenLimit)).toBe(false);

    const before = lists().length;
    await clickView('Analytics');
    // Every list read issued once Analytics is selected, whatever its limit.
    const open = lists().slice(before);
    expect(open.map((p) => p.status).sort()).toEqual([...OPEN_STATUSES].sort());
    for (const p of open) expect(p.view).toBe('card');
  });

  it('says `showing X of Y open` when an open read is partial', async () => {
    mockApi.tasks.list.mockImplementation((p: Params = {}) => {
      if (p.limit === TASKS_CONFIG.analyticsOpenLimit && p.status === 'todo') {
        return Promise.resolve({ tasks: [mk(1, { status: 'todo' }), mk(2, { status: 'todo' })], total: 700 });
      }
      return Promise.resolve({ tasks: [], total: 0 });
    });
    await mount();
    await settle();
    await clickView('Analytics');
    expect(container.textContent).toContain('showing 2 of 700 open');
  });

  it('shows no partial notice when the open reads are complete', async () => {
    await mount();
    await settle();
    await clickView('Analytics');
    expect(container.textContent).not.toMatch(/showing \d+ of [\d,]+ open/);
  });
});
