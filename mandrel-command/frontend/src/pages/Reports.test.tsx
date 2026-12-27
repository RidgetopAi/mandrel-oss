/**
 * Reports page tests: newest-first rows with the title fallback and unread dots; the source
 * filter reaching the contexts search; open-marks-read exactly once; the empty state; the
 * reader's sanitization (untrusted content must never become live DOM); the nav badge.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({
  api: { contexts: { search: vi.fn(), update: vi.fn() } },
}));

const PAGE_PROJECT = { id: 'aaaaaaaa-0000-4000-8000-aaaaaaaa0001', name: 'acme-project' };
vi.mock('../contexts/ProjectContext', () => ({
  useProjectContext: () => ({
    setSelectedProjectId: () => undefined,
    currentProject: null,
    allProjects: [PAGE_PROJECT],
    loading: false,
    selectedProjectId: PAGE_PROJECT.id,
    projectsUnavailable: false,
  }),
  useEffectiveProjectId: () => PAGE_PROJECT.id,
}));
vi.mock('../hooks/useSettings', () => ({
  useSettings: () => ({ defaultProjectId: PAGE_PROJECT.id }),
}));

import Reports from './Reports';
import { ReportReader } from './reports/ReportReader';
import { ReportsBadge } from '../components/shell/Sidebar';
import { api } from '../api';
import type { Context } from '../types/context';

const mockApi = api as unknown as {
  contexts: { search: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
};

const mk = (id: string, over: Partial<Context>): Context =>
  ({ id, type: 'report', content: 'body', created_at: '2026-09-01T00:00:00.000Z', ...over }) as Context;

const OLDEST = mk('r1', { content: 'old body', created_at: '2026-09-01T00:00:00.000Z', metadata: { title: 'Oldest report', source: 'digest', readAt: '2026-09-02T00:00:00.000Z' } });
const MIDDLE = mk('r2', { content: '## Heading Fallback\n\ntext', created_at: '2026-09-02T00:00:00.000Z', metadata: { source: 'digest' } });
const NEWEST = mk('r3', { content: 'new body', created_at: '2026-09-03T00:00:00.000Z', metadata: { title: 'Newest report', source: 'audit' } });
// The server returns newest first (sort_order desc); the page must keep that order.
const NEWEST_FIRST = [NEWEST, MIDDLE, OLDEST];

let container: HTMLDivElement;
let root: Root;

async function mountUi(ui: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const click = async (el: Element | null) => {
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

async function chooseSource(label: string) {
  await click(container.querySelector('button[aria-haspopup="listbox"][aria-label="Source"]'));
  const opt = Array.from(container.querySelectorAll('[role="option"]')).find(
    (li) => (li.textContent ?? '').trim() === label,
  );
  if (!opt) throw new Error(`option ${label} missing`);
  await click(opt);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.contexts.search.mockImplementation((p: { source?: string }) => {
    const rows = p.source ? NEWEST_FIRST.filter((r) => (r.metadata as { source?: string }).source === p.source) : NEWEST_FIRST;
    return Promise.resolve({ contexts: rows, total: rows.length, limit: 25, offset: 0, page: 1 });
  });
  mockApi.contexts.update.mockResolvedValue({});
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

describe('Reports — list', () => {
  it('requests type report, created_at desc, and renders rows newest first with title fallback + unread dots only on unread rows', async () => {
    await mountUi(<Reports />);
    await settle();
    const first = mockApi.contexts.search.mock.calls[0][0];
    expect(first).toMatchObject({ type: 'report', sort_by: 'created_at', sort_order: 'desc' });

    const rows = Array.from(container.querySelectorAll('[data-testid^="report-row-"]'));
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual(['report-row-r3', 'report-row-r2', 'report-row-r1']);
    expect(rows[0].textContent).toContain('Newest report');
    expect(rows[1].textContent).toContain('Heading Fallback'); // first line, leading #'s removed
    expect(rows[1].textContent).not.toContain('##');
    expect(rows[0].querySelector('[data-testid="report-unread-dot"]')).not.toBeNull();
    expect(rows[1].querySelector('[data-testid="report-unread-dot"]')).not.toBeNull();
    expect(rows[2].querySelector('[data-testid="report-unread-dot"]')).toBeNull(); // readAt set
  });

  it('choosing source digest calls the contexts search with source digest', async () => {
    await mountUi(<Reports />);
    await settle();
    await chooseSource('digest');
    await settle();
    const last = mockApi.contexts.search.mock.calls.at(-1)![0];
    expect(last.source).toBe('digest');
    expect(container.querySelectorAll('[data-testid^="report-row-"]')).toHaveLength(2);
  });

  it('zero rows renders the empty state naming type report', async () => {
    mockApi.contexts.search.mockResolvedValue({ contexts: [], total: 0, limit: 25, offset: 0, page: 1 });
    await mountUi(<Reports />);
    await settle();
    const text = container.textContent ?? '';
    expect(text).toContain('context tool');
    expect(text).toContain('action store');
    expect(text).toContain('type report');
  });
});

describe('Reports — open marks read', () => {
  it('opening an unread report calls update once with an ISO metadata.readAt', async () => {
    await mountUi(<Reports />);
    await settle();
    await click(container.querySelector('[data-testid="report-row-r3"]'));
    await settle();
    expect(container.querySelector('[data-testid="report-reader"]')?.textContent).toContain('new body');
    expect(mockApi.contexts.update).toHaveBeenCalledTimes(1);
    const [id, body] = mockApi.contexts.update.mock.calls[0];
    expect(id).toBe('r3');
    const readAt = body.metadata.readAt as string;
    expect(new Date(readAt).toISOString()).toBe(readAt);
  });

  it('opening a read report does not call update', async () => {
    await mountUi(<Reports />);
    await settle();
    await click(container.querySelector('[data-testid="report-row-r1"]'));
    await settle();
    expect(container.querySelector('[data-testid="report-reader"]')?.textContent).toContain('old body');
    expect(mockApi.contexts.update).not.toHaveBeenCalled();
  });
});

describe('ReportReader — untrusted content', () => {
  it('renders no script, no img with onerror, no javascript: href; lists only http(s) metadata.links', async () => {
    const evil = mk('x', {
      content: '<script>x()</script><img src=x onerror=alert(1)>[c](javascript:alert(1))',
      metadata: { links: [{ url: 'https://example.com/a', label: 'Ex' }, 'javascript:alert(2)'] },
    });
    await mountUi(<ReportReader report={evil} />);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img[onerror]')).toBeNull();
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '');
    expect(hrefs.some((h) => h.toLowerCase().startsWith('javascript:'))).toBe(false);
    const links = container.querySelector('[data-testid="report-links"]');
    expect(links?.querySelectorAll('a')).toHaveLength(1);
    expect(links?.querySelector('a')?.getAttribute('rel')).toContain('noopener');
  });
});

describe('ReportsBadge', () => {
  it('shows 3 for an unread total of 3', async () => {
    mockApi.contexts.search.mockResolvedValue({ contexts: [], total: 3, limit: 1, offset: 0, page: 1 });
    await mountUi(<ReportsBadge />);
    await settle();
    expect(container.querySelector('[data-testid="reports-badge"]')?.textContent).toBe('3');
    expect(mockApi.contexts.search.mock.calls[0][0]).toMatchObject({ type: 'report', unread: true, limit: 1 });
  });

  it('is absent for 0', async () => {
    mockApi.contexts.search.mockResolvedValue({ contexts: [], total: 0, limit: 1, offset: 0, page: 1 });
    await mountUi(<ReportsBadge />);
    await settle();
    expect(container.querySelector('[data-testid="reports-badge"]')).toBeNull();
  });
});
