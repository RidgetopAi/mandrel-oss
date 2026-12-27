/** StoryView "Worked here" — one linked row per workedHere record, absent when empty. */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, afterEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { ThreadGraph, WorkedHereRecord } from '../../api/domains/treewalker';
import { buildNavHref } from '../../utils/navIdLinkify';
import { StoryView } from './StoryView';
import { WORKED_HERE_CONFIG } from './config';
import { DEMO_THREAD } from './demoBranch.fixture';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const rec = (id: string, title: string, whats: string[]): WorkedHereRecord => ({
  id,
  type: 'task',
  title,
  url: `/r/${id.replace(/-/g, '')}`,
  changes: whats.map((what, i) => ({ at: `2026-10-0${3 - i}T10:00:00.000Z`, actor: 'coordinator', what })),
  lastChangedAt: '2026-10-03T10:00:00.000Z',
});

let root: Root;
let container: HTMLDivElement;
const mount = (workedHere: WorkedHereRecord[]) => {
  const graph: ThreadGraph = { ...DEMO_THREAD, workedHere };
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container);
    root.render(
      <MemoryRouter>
        <StoryView graph={graph} unavailable={false} isLoading={false} />
      </MemoryRouter>,
    );
  });
};
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('StoryView — Worked here', () => {
  it('renders one row per record, each linking to buildNavHref(id) and showing its changes', () => {
    mount([rec(A, 'first worked', ['added a note', 'fixed a typo']), rec(B, 'second worked', ['status change'])]);
    const section = container.querySelector('[data-testid="tw-worked-here"]')!;
    expect(section).not.toBeNull();
    expect(section.textContent).toContain(WORKED_HERE_CONFIG.heading);
    const rows = [...section.querySelectorAll('[data-testid="tw-worked-row"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('a')!.getAttribute('href')).toBe(buildNavHref(A));
    expect(rows[1].querySelector('a')!.getAttribute('href')).toBe(buildNavHref(B));
    expect(rows[0].textContent).toContain('first worked');
    expect(rows[0].textContent).toContain('added a note');
    expect(rows[0].textContent).toContain('fixed a typo');
    expect(rows[1].textContent).toContain('status change');
  });

  it('sits below the members (after the story chapters in the main column)', () => {
    mount([rec(A, 'first worked', ['x'])]);
    const section = container.querySelector('[data-testid="tw-worked-here"]')!;
    const chapters = container.querySelectorAll('section[aria-label]:not([data-testid])');
    expect(chapters.length).toBeGreaterThan(0);
    const last = chapters[chapters.length - 1];
    // eslint-disable-next-line no-bitwise
    expect(last.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is absent when workedHere is empty', () => {
    mount([]);
    expect(container.querySelector('[data-testid="tw-worked-here"]')).toBeNull();
    expect(container.textContent).not.toContain(WORKED_HERE_CONFIG.heading);
  });
});
