/** HeaderRow branch picker — server search, selection URL contract, limit and pins. */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../api', () => ({
  api: { treewalker: { getBranches: vi.fn(), pin: vi.fn(async () => undefined), unpin: vi.fn(async () => undefined) } },
}));

import { api } from '../../api';
import { HeaderRow } from './HeaderRow';
import { BRANCH_SEARCH_DEBOUNCE_MS, multiSelectMax } from './config';
import { parseWith, type BranchSelection } from './selection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tw = (api as unknown as { treewalker: Record<'getBranches' | 'pin' | 'unpin', ReturnType<typeof vi.fn>> }).treewalker;
const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const mk = (n: number, over: Record<string, unknown> = {}) => ({
  spineId: id(n), spineType: 'task', name: `branch-${n}`, named: true, members: n, lastActiveAt: '2026-10-01T00:00:00Z',
  open: false, isTopLevel: true, sectionCount: 0, pinned: false, ...over,
});
const wrap = (b: unknown[]) => ({ branches: b, total: b.length, cap: 30, sinceDays: 45 });

let container: HTMLDivElement;
let root: Root;
let selections: BranchSelection[];
const scope = () => ({ headers: { 'X-Project-ID': 'p1' } });

/** Mount with a stateful parent so the URL contract (anchor + with) round-trips like the page. */
function mount(initial: BranchSelection = { anchor: null, extras: [] }, sinceDays?: number) {
  selections = [];
  const Host: React.FC = () => {
    const [sel, setSel] = React.useState(initial);
    return (
      <HeaderRow
        projectName="p" projectId="p1" scope={scope as never} sinceDays={sinceDays} onSinceChange={() => undefined}
        anchorId={sel.anchor} extraIds={sel.extras} currentLabel={undefined}
        onSelectionChange={(s) => { selections.push(s); setSel(s); }}
        onlyProven={false} onToggleOnlyProven={() => undefined} onJumpToTrunk={() => undefined} disabled={false} jumpDisabled={false}
      />
    );
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container);
    root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })}><Host /></QueryClientProvider>);
  });
}
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const open = async () => { act(() => container.querySelector<HTMLElement>('[data-testid="tw-branch-select"]')!.click()); await flush(); };
const row = (n: number) => container.querySelector(`[data-spine-id="${id(n)}"]`)!;
const check = (n: number) => act(() => (row(n).querySelector('[data-testid="tw-branch-check"]') as HTMLElement).click());
const name = (n: number) => act(() => (row(n).querySelector('[data-testid="tw-branch-name"]') as HTMLElement).click());
const last = () => selections.at(-1)!;
const url = (s: BranchSelection) => ({ anchor: s.anchor, with: s.extras.join(',') });

beforeEach(() => { tw.getBranches.mockReset(); tw.pin.mockClear(); tw.unpin.mockClear(); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('HeaderRow — server search', () => {
  it('typing asks with q and NO sinceDays, renders a 200-day-old match; clearing returns to the ranged list', async () => {
    const old = mk(9, { name: 'alpha-old', lastActiveAt: '2026-04-20T00:00:00Z' });
    tw.getBranches.mockImplementation(async (_c: unknown, query: { q?: string }) => (query.q ? wrap([old]) : wrap([mk(1)])));
    mount(undefined, 45);
    await open();
    expect(tw.getBranches.mock.calls.at(-1)![1]).toMatchObject({ sinceDays: 45 });
    expect(tw.getBranches.mock.calls.at(-1)![1].q).toBeUndefined();

    const box = container.querySelector<HTMLInputElement>('[data-testid="tw-branch-search"]')!;
    const type = (v: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, v);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    type('alpha');
    await act(async () => { await new Promise((r) => setTimeout(r, BRANCH_SEARCH_DEBOUNCE_MS + 50)); });
    await flush();
    const call = tw.getBranches.mock.calls.at(-1)![1];
    expect(call.q).toBe('alpha');
    expect(call.sinceDays).toBeUndefined();
    expect(row(9).textContent).toContain('alpha-old');

    tw.getBranches.mockClear();
    type('');
    await act(async () => { await new Promise((r) => setTimeout(r, BRANCH_SEARCH_DEBOUNCE_MS + 50)); });
    await flush();
    // The ranged list is back (served from the cache of the first ask, whose args were asserted
    // above); nothing asked with q after the box was cleared.
    expect(tw.getBranches.mock.calls.every((c) => c[1].q === undefined)).toBe(true);
    expect(container.querySelector(`[data-spine-id="${id(1)}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-spine-id="${id(9)}"]`)).toBeNull();
  });
});

describe('HeaderRow — selection contract', () => {
  it('checks make anchor then with; a name click keeps extras; unchecks promote and clear', async () => {
    tw.getBranches.mockResolvedValue(wrap([mk(1), mk(2), mk(3)]));
    mount();
    await open();
    check(1);
    expect(url(last())).toEqual({ anchor: id(1), with: '' });
    check(2); check(3);
    expect(url(last())).toEqual({ anchor: id(1), with: `${id(2)},${id(3)}` });
    name(3);
    expect(last().anchor).toBe(id(3));
    expect([...last().extras].sort()).toEqual([id(1), id(2)].sort());
    // unchecking the primary promotes the first extra
    check(3);
    expect(last().anchor).toBe(last().extras.length === 1 ? last().anchor : null);
    expect(last().anchor).toBe(id(1));
    expect(last().extras).toEqual([id(2)]);
    check(1); check(2);
    expect(url(last())).toEqual({ anchor: null, with: '' });
  });

  it('parses the with param', () => {
    expect(parseWith('a, b,,c')).toEqual(['a', 'b', 'c']);
    expect(parseWith(null)).toEqual([]);
  });
});

describe('HeaderRow — limit and pins', () => {
  it('at multiSelectMax every unchecked box is disabled and "limit 10" shows; unchecking re-enables', async () => {
    const all = Array.from({ length: multiSelectMax + 2 }, (_, i) => mk(i + 1));
    tw.getBranches.mockResolvedValue(wrap(all));
    mount({ anchor: id(1), extras: all.slice(1, multiSelectMax).map((b) => b.spineId) });
    await open();
    const boxes = [...container.querySelectorAll<HTMLInputElement>('[data-testid="tw-branch-check"]')];
    expect(boxes.filter((b) => !b.checked).every((b) => b.disabled)).toBe(true);
    expect(boxes.filter((b) => b.checked)).toHaveLength(multiSelectMax);
    expect(container.querySelector('[data-testid="tw-branch-limit"]')!.textContent).toBe('limit 10');
    check(2);
    const after = [...container.querySelectorAll<HTMLInputElement>('[data-testid="tw-branch-check"]')];
    expect(after.some((b) => !b.checked && b.disabled)).toBe(false);
    expect(container.querySelector('[data-testid="tw-branch-limit"]')).toBeNull();
  });

  it('pinned rows render in Pinned and the toggle pins / unpins that spine id', async () => {
    tw.getBranches.mockResolvedValue(wrap([mk(1, { pinned: true }), mk(2)]));
    mount();
    await open();
    const pinned = container.querySelector('[data-testid="tw-branch-pinned"]')!;
    expect(pinned.querySelector(`[data-spine-id="${id(1)}"]`)).not.toBeNull();
    expect(pinned.querySelector(`[data-spine-id="${id(2)}"]`)).toBeNull();
    await act(async () => { (row(1).querySelector('[data-testid="tw-branch-pin"]') as HTMLElement).click(); });
    await flush();
    expect(tw.unpin.mock.calls[0][0]).toBe(id(1));
    await act(async () => { (row(2).querySelector('[data-testid="tw-branch-pin"]') as HTMLElement).click(); });
    await flush();
    expect(tw.pin.mock.calls[0][0]).toBe(id(2));
  });
});
