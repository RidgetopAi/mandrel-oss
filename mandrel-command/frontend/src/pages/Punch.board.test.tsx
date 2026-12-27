/**
 * Punch board — request shape, true header total, card view and cache separation.
 *
 * The page used to read the WHOLE project (`GET /api/tasks?limit=2000`, 17 MB, capped, so
 * the header undercounted and the spinner waited on it). It now reads only the board's
 * columns (card view, ≤ one column page each) plus two tiny count reads; the header is the
 * sum of the columns' uncapped `total`s. Same raw react-dom harness as the rest of the Punch
 * suite, with the unified `api` client mocked so the WIRE is what is asserted.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({
  api: {
    tasks: { list: vi.fn(), get: vi.fn() },
    resolve: { record: vi.fn() },
    attachments: { listForTasks: vi.fn(async () => []) },
  },
}));

const TEST_PROJECT = { id: 'f0f0f0f0-1111-4111-8111-f0f0f0f0f0f0', name: 'Test Project' };

vi.mock('../contexts/ProjectContext', () => ({
  useProjectContext: () => ({
    selectedProjectId: undefined,
    setSelectedProjectId: () => undefined,
    currentProject: null,
    allProjects: [TEST_PROJECT],
    loading: false,
    projectsUnavailable: false,
  }),
  useEffectiveProjectId: () => TEST_PROJECT.id,
}));
vi.mock('../hooks/useSettings', () => ({
  useSettings: () => ({ defaultProjectId: TEST_PROJECT.id }),
}));

import Punch from './Punch';
import { api } from '../api';
import { queryKeys } from '../lib/queryKeys';
import { useTaskColumnPage } from './tasks/hooks';
import { PUNCH_CONFIG } from './punch/config';

const mockList = api.tasks.list as unknown as ReturnType<typeof vi.fn>;

const COLUMN_TOTALS: Record<string, number> = {
  draft: 2,
  ready: 18,
  claimed: 3,
  verifying: 1,
  evidence: 0,
  merged: 1700,
  deployed: 496,
  blocked: 10,
};
const STATUS_OF: Record<string, string> = {
  draft: 'todo',
  ready: 'todo',
  claimed: 'in_progress',
  verifying: 'in_progress',
  evidence: 'in_progress',
  merged: 'completed',
  deployed: 'completed',
  blocked: 'blocked',
};
const ATTENTION_TOTALS: Record<string, number> = { ...COLUMN_TOTALS, merged: 4, deployed: 2, ready: 1 };
const BOARD_TOTAL = 2230;
// Three titles across different columns carry the search word.
const NEEDLE_AT: Record<string, number[]> = { ready: [0, 1], merged: [0] };

function rowsFor(col: string, n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${col.slice(0, 2)}${String(i).padStart(6, '0')}-1111-4111-8111-000000000000`,
    title: NEEDLE_AT[col]?.includes(i) ? `Needle ${col} ${i}` : `Card ${col} ${i}`,
    description: '',
    type: 'feature',
    priority: 'medium',
    status: STATUS_OF[col],
    stage: col === 'blocked' ? 'ready' : col,
    tags: [],
    project_id: TEST_PROJECT.id,
    created_at: '2026-12-01T00:00:00Z',
    metadata: { punch: { proofKind: 'test' } },
  }));
}

/** A server stand-in: honours stage / status / limit / needs_attention, ≤ limit rows. */
function serverList(params: Record<string, unknown>) {
  const limit = Number(params.limit);
  const totals = params.needs_attention ? ATTENTION_TOTALS : COLUMN_TOTALS;
  const stages = typeof params.stage === 'string' ? params.stage.split(',') : [];
  if (params.status === 'blocked') {
    return { tasks: rowsFor('blocked', Math.min(limit, totals.blocked)), total: totals.blocked };
  }
  if (stages.length === 1) {
    const col = stages[0];
    return { tasks: rowsFor(col, Math.min(limit, totals[col])), total: totals[col] };
  }
  // a multi-stage COUNT read: only its `total` matters
  return { tasks: [], total: stages.reduce((n, s) => n + (totals[s] ?? 0), 0) };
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
        <MemoryRouter initialEntries={['/punch']}>
          <Punch />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

async function settle() {
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const headerText = () => container.querySelector('header')?.textContent ?? '';
const cardCount = () => container.querySelectorAll('button[aria-current]').length;
const listCalls = () => mockList.mock.calls.map((c) => c[0] as Record<string, unknown>);

beforeEach(() => {
  vi.clearAllMocks();
  // Desktop layout: every column renders at once.
  window.matchMedia = ((q: string) => ({
    matches: true,
    media: q,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  mockList.mockImplementation(async (params: Record<string, unknown>) => serverList(params));
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

describe('Punch board — request shape', () => {
  it('every list read on mount is filtered by stage/status and no larger than a column page', async () => {
    await mount();
    await settle();
    const calls = listCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const p of calls) {
      expect(p.stage !== undefined || p.status !== undefined).toBe(true);
      expect(Number(p.limit)).toBeLessThanOrEqual(PUNCH_CONFIG.colCardCap);
    }
    // the column reads (not the count reads) ask for the card view
    const columnReads = calls.filter((p) => Number(p.limit) === PUNCH_CONFIG.colCardCap);
    expect(columnReads).toHaveLength(8);
    for (const p of columnReads) expect(p.view).toBe('card');
  });

  it('Punch.tsx neither imports nor calls useTaskList', () => {
    const src = readFileSync(resolve(__dirname, 'Punch.tsx'), 'utf8');
    expect(src.match(/useTaskList/g)).toBeNull();
  });
});

describe('Punch board — uncapped header total', () => {
  it('reads the sum of the columns\' real totals, with the attention filter off AND on', async () => {
    await mount();
    await settle();
    expect(headerText()).toContain(`${BOARD_TOTAL.toLocaleString()} on the board`);
    expect(headerText()).toContain('2,230 on the board');

    const btn = container.querySelector('[data-testid="attention-filter"]') as HTMLButtonElement;
    await act(async () => btn.click());
    await settle();
    // the attention reads really went out and report other totals…
    expect(listCalls().some((p) => p.needs_attention === 1)).toBe(true);
    // …but the header is the whole board
    expect(headerText()).toContain('2,230 on the board');
    for (const p of listCalls()) expect(Number(p.limit)).toBeLessThanOrEqual(PUNCH_CONFIG.colCardCap);
  });
});

describe('Punch board — search count', () => {
  it('reads "V of T on the board" where V is the cards rendered', async () => {
    await mount();
    await settle();
    expect(cardCount()).toBeGreaterThan(3);
    const input = container.querySelector('input[aria-label="Search punches"]') as HTMLInputElement;
    await act(async () => typeInto(input, 'needle'));
    await settle();
    expect(headerText()).toContain('3 of 2,230 on the board');
    expect(cardCount()).toBe(3);
  });
});

describe('Punch board — gate', () => {
  it('renders the columns once the column and count reads resolve, never issuing a whole-project read', async () => {
    await mount();
    await settle();
    expect(container.textContent).not.toContain("Couldn't load the punch list");
    expect(cardCount()).toBeGreaterThan(0);
    for (const p of listCalls()) expect(p.stage !== undefined || p.status !== undefined).toBe(true);
  });

  it('shows the board error when the count read rejects', async () => {
    mockList.mockImplementation(async (params: Record<string, unknown>) => {
      if (Number(params.limit) === PUNCH_CONFIG.countReadLimit) throw new Error('count boom');
      return serverList(params);
    });
    await mount();
    await settle();
    expect(container.textContent).toContain("Couldn't load the punch list");
    expect(cardCount()).toBe(0);
  });
});

describe('Punch board — cache separation', () => {
  it('the column key differs between the card view and the full view', () => {
    const args = [TEST_PROJECT.id, 'blocked', null, null, false, 60] as const;
    expect(queryKeys.tasks.column(...args, 'card')).not.toEqual(queryKeys.tasks.column(...args, 'full'));
  });

  it('Punch column reads pass the card view; a Tasks-board read keeps the full view', async () => {
    function Probe() {
      useTaskColumnPage(TEST_PROJECT.id, () => ({}), { status: 'blocked', limit: 60 });
      return null;
    }
    const el = document.createElement('div');
    document.body.appendChild(el);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: Root;
    await act(async () => {
      r = createRoot(el);
      r.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    await settle();
    const full = listCalls().filter((p) => p.status === 'blocked');
    expect(full).toHaveLength(1);
    expect(full[0]).not.toHaveProperty('view');
    expect(
      client.getQueryCache().findAll({ queryKey: queryKeys.tasks.column(TEST_PROJECT.id, 'blocked', null, null, false, 60, 'full') }),
    ).toHaveLength(1);
    act(() => r.unmount());
    el.remove();

    const board = readFileSync(resolve(__dirname, 'punch/PunchBoard.tsx'), 'utf8');
    expect((board.match(/= useTaskColumnPage\(/g) ?? []).length).toBe(8);
    expect((board.match(/view: PUNCH_CONFIG\.columnView/g) ?? []).length).toBe(8);
    const tasksCol = readFileSync(resolve(__dirname, 'tasks/BoardColumn.tsx'), 'utf8');
    expect(tasksCol).not.toMatch(/view\s*:/);
  });
});
