/** MapView — renders the pure layout; a branch click targets Story on its spine. */
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { BranchSummary } from '../../api/domains/treewalker';
import { api } from '../../api';
import { MapView } from './MapView';
import { MAP_FIXTURE_IDS, mapFixture } from './mapBranches.fixture';
import { MAP_SCOPE_ALL, URL_PARAMS } from './config';

vi.mock('../../api', () => ({ api: { treewalker: { getBranches: vi.fn() } } }));
const getBranches = (api as unknown as { treewalker: { getBranches: ReturnType<typeof vi.fn> } }).treewalker.getBranches;
beforeEach(() => getBranches.mockReset());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse('2026-10-30T12:00:00.000Z');
const Probe = () => <div data-testid="loc">{useLocation().search}</div>;
const mount = (anchorId?: string, url = '/treewalker?view=map&project=p1', served?: BranchSummary[]) => {
  const { branches, trunk } = mapFixture(NOW);
  const container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    createRoot(container).render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[url]}>
        <Probe />
        <MapView
          projectId="p1"
          scope={() => ({})}
          branches={served ?? branches.branches}
          trunk={trunk}
          sinceDays={branches.sinceDays}
          unbranched={branches.unbranched}
          unavailable={false}
          isLoading={false}
          now={NOW}
          anchorId={anchorId}
        />
      </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  return container;
};

describe('MapView', () => {
  it('draws the trunk with its handoff count and a you-are-here marker', () => {
    const c = mount();
    expect(c.querySelector('[data-testid="tw-map-trunk-count"]')!.textContent).toBe('trunk · 214 handoffs');
    expect(c.querySelector('[data-testid="tw-map-here"]')!.textContent).toBe('you are here');
  });

  it('draws every branch on its own row with two connectors, and stations on the milestone branch', () => {
    const c = mount();
    const branches = [...c.querySelectorAll('[data-testid="tw-map-branch"]')];
    expect(branches).toHaveLength(5);
    const overlappingRows = branches.slice(0, 3).map((b) => b.getAttribute('data-row'));
    expect(new Set(overlappingRows).size).toBe(3);
    expect(c.querySelectorAll('[data-testid="tw-map-connector"]')).toHaveLength(10);
    const backstory = c.querySelector(`[data-spine-id="${MAP_FIXTURE_IDS.backstory}"]`)!;
    expect(backstory.querySelectorAll('[data-testid="tw-map-station"]')).toHaveLength(2);
    expect(c.querySelectorAll('[data-testid="tw-map-station"]')).toHaveLength(3);
  });

  it('states the unbranched share as served', () => {
    expect(mount().querySelector('[data-testid="tw-map-unbranched"]')!.textContent).toBe(
      'Not on any branch: 41% of records in the last 60 days',
    );
  });

  it('clicking a branch opens Story anchored on its spine', () => {
    const c = mount();
    const a = c.querySelector<SVGAElement>(`[data-spine-id="${MAP_FIXTURE_IDS.ossPhases}"]`)!;
    const url = new URL(a.getAttribute('href')!, 'http://x');
    expect(url.searchParams.get(URL_PARAMS.view)).toBe('story');
    expect(url.searchParams.get(URL_PARAMS.anchor)).toBe(MAP_FIXTURE_IDS.ossPhases);
    expect(url.searchParams.get('project')).toBe('p1');
  });

  describe('selected branch focus', () => {
    const sel = MAP_FIXTURE_IDS.backstory;
    const allUrl = `/treewalker?view=map&project=p1&${URL_PARAMS.mapScope}=${MAP_SCOPE_ALL}`;
    it('marks the anchored branch selected, dims the rest, and puts you-are-here on its line', () => {
      const c = mount(sel, allUrl);
      const all = [...c.querySelectorAll('[data-testid="tw-map-branch"]')];
      const selected = all.filter((b) => b.hasAttribute('data-selected'));
      expect(selected.map((b) => b.getAttribute('data-spine-id'))).toEqual([sel]);
      expect(all.filter((b) => b.hasAttribute('data-dimmed'))).toHaveLength(all.length - 1);
      expect(selected[0].querySelector('[data-testid="tw-map-branch-here"]')!.textContent).toBe('you are here');
      expect(c.querySelectorAll('[data-testid="tw-map-branch-here"]')).toHaveLength(1);
      expect(c.querySelector('[data-testid="tw-map-here"]')!.textContent).toBe('');
    });

    it('Selected only draws no trunk head; you-are-here sits on the branch line. All branches keeps the head', () => {
      const c = mount(sel);
      expect(c.querySelector('[data-testid="tw-map-here"]')).toBeNull();
      expect(c.querySelectorAll('[data-testid="tw-map-branch-here"]')).toHaveLength(1);
      expect(mount(sel, allUrl).querySelector('[data-testid="tw-map-here"]')).not.toBeNull();
    });

    it('with no anchor nothing is marked', () => {
      const c = mount();
      expect(c.querySelectorAll('[data-selected],[data-dimmed]')).toHaveLength(0);
    });

    it('with an anchor and no scope param only the anchored branch renders, and Selected only is active', () => {
      const c = mount(sel);
      const ids = [...c.querySelectorAll('[data-testid="tw-map-branch"]')].map((b) => b.getAttribute('data-spine-id'));
      expect(ids).toEqual([sel]);
      expect(c.querySelector('[data-testid="tw-map-scope-selected"]')!.getAttribute('aria-current')).toBe('true');
      expect(c.querySelector('[data-testid="tw-map-scope-all"]')!.hasAttribute('aria-current')).toBe(false);
    });

    it('mapScope=all renders every branch and All branches is active', () => {
      const c = mount(sel, allUrl);
      expect(c.querySelectorAll('[data-testid="tw-map-branch"]')).toHaveLength(5);
      expect(c.querySelector('[data-testid="tw-map-scope-all"]')!.getAttribute('aria-current')).toBe('true');
    });

    it('with no anchor every branch renders', () => {
      expect(mount().querySelectorAll('[data-testid="tw-map-branch"]')).toHaveLength(5);
    });
  });

  describe('chosen set', () => {
    const A = MAP_FIXTURE_IDS.backstory;
    const B = '9dff0000-0000-4000-8000-000000000000';
    const offList = (): BranchSummary => ({
      ...mapFixture(NOW).branches.branches[0],
      spineId: B,
      name: 'Old pinned branch',
      firstActiveAt: new Date(NOW - 200 * 86_400_000).toISOString(),
      lastActiveAt: new Date(NOW - 190 * 86_400_000).toISOString(),
      milestones: [],
    });
    const url = `/treewalker?view=map&project=p1&anchor=${A}&with=${B}`;
    const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
    const setup = async () => {
      getBranches.mockResolvedValue({ branches: [offList()], total: 1, cap: 30, sinceDays: 45, unbranched: { total: 0, unbranched: 0, windowDays: 45 } });
      const c = mount(A, url);
      await flush();
      return c;
    };

    it('fetches an extra missing from the served list by id, draws both lines, one you-are-here on the primary', async () => {
      const c = await setup();
      expect(getBranches.mock.calls.at(-1)![1]).toMatchObject({ ids: [B] });
      const ids = [...c.querySelectorAll('[data-testid="tw-map-branch"]')].map((e) => e.getAttribute('data-spine-id'));
      expect(ids.sort()).toEqual([A, B].sort());
      const here = c.querySelectorAll('[data-testid="tw-map-branch-here"]');
      expect(here).toHaveLength(1);
      expect(c.querySelector(`[data-spine-id="${A}"]`)!.contains(here[0])).toBe(true);
      expect(c.querySelector(`[data-spine-id="${B}"]`)!.contains(here[0])).toBe(false);
    });

    it("clicking the extra's line makes it primary, keeps the set, and moves you-are-here", async () => {
      const c = await setup();
      await act(async () => { c.querySelector<SVGAElement>(`[data-spine-id="${B}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
      await flush();
      const loc = new URLSearchParams(c.querySelector('[data-testid="loc"]')!.textContent!);
      expect(loc.get('anchor')).toBe(B);
      expect(loc.get('with')).toBe(A);
      const here = c.querySelectorAll('[data-testid="tw-map-branch-here"]');
      expect(here).toHaveLength(1);
      expect(c.querySelector(`[data-spine-id="${B}"]`)!.contains(here[0])).toBe(true);
    });
  });
});
