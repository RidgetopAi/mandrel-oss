/**
 * DecisionEditDrawer — which Status options a decision is offered, and what Save sends.
 * 'Superseded' is offered only to a decision that is already superseded (by status or by
 * a non-empty supersededBy), because the drawer has no field to name a replacement.
 *
 * Harness: raw react-dom + React.act (this repo has no @testing-library).
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const P_ALPHA = 'aaaa1111-1111-4111-8111-aaaa11111111';
const REPLACEMENT = 'bbbb2222-2222-4222-8222-bbbb22222222';

vi.mock('../../api', () => ({
  api: { decisions: { update: vi.fn() } },
}));

import { api } from '../../api';
import { DecisionEditDrawer } from './DecisionEditDrawer';
import type { Decision } from '../../types/decision';

const mockApi = api as unknown as { decisions: { update: ReturnType<typeof vi.fn> } };

const makeDecision = (over: Partial<Decision> = {}): Decision =>
  ({
    id: 'dddddddd-0000-4000-8000-000000000001',
    project_id: P_ALPHA,
    title: 'Pick a queue',
    status: 'active',
    outcomeStatus: 'unknown',
    supersededBy: null,
    ...over,
  }) as Decision;

let container: HTMLDivElement;
let root: Root;

function mount(decision: Decision) {
  container = document.createElement('div');
  document.body.appendChild(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  act(() => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={client}>
        <DecisionEditDrawer decision={decision} open onClose={() => {}} pageProjectId={P_ALPHA} />
      </QueryClientProvider>,
    );
  });
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const click = (el: Element | null | undefined) =>
  act(() => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

function statusOptions(): string[] {
  const trigger = document.querySelector('button[aria-haspopup="listbox"][aria-label="Status"]');
  expect(trigger).not.toBeNull();
  click(trigger);
  return Array.from(document.querySelectorAll('[role="option"]')).map((o) =>
    (o.textContent ?? '').replace(/✓/g, '').trim(),
  );
}

async function save() {
  const btn = Array.from(document.querySelectorAll('button')).find(
    (b) => (b.textContent ?? '').trim() === 'Save outcome',
  );
  expect(btn).toBeDefined();
  click(btn);
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.decisions.update.mockResolvedValue({});
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

const FOUR = ['Active', 'Under review', 'Superseded', 'Deprecated'];

describe('Status options offered by the edit drawer', () => {
  it('(1) an active decision with no pointer is not offered Superseded', async () => {
    mount(makeDecision());
    await settle();
    expect(statusOptions()).toEqual(['Active', 'Under review', 'Deprecated']);
  });

  it('(2) a superseded decision with a pointer is offered Superseded', async () => {
    mount(makeDecision({ status: 'superseded', supersededBy: REPLACEMENT }));
    await settle();
    expect(statusOptions()).toEqual(FOUR);
  });

  it('(3) a superseded decision with no pointer is still offered Superseded', async () => {
    mount(makeDecision({ status: 'superseded', supersededBy: null }));
    await settle();
    expect(statusOptions()).toEqual(FOUR);
  });

  it('(4) a pointer with no status in the read is offered Superseded', async () => {
    mount(makeDecision({ status: undefined, supersededBy: REPLACEMENT }));
    await settle();
    expect(statusOptions()).toEqual(FOUR);
  });
});

describe('What Save outcome sends', () => {
  it('(5) a superseded decision saves status superseded with its outcomeStatus', async () => {
    mount(makeDecision({ status: 'superseded', supersededBy: REPLACEMENT, outcomeStatus: 'mixed' }));
    await settle();
    await save();
    expect(mockApi.decisions.update).toHaveBeenCalledTimes(1);
    const args = mockApi.decisions.update.mock.calls[0];
    expect(JSON.stringify(args)).toContain('"status":"superseded"');
    expect(JSON.stringify(args)).toContain('"outcomeStatus":"mixed"');
  });

  it('(6) an under_review decision saves status under_review', async () => {
    mount(makeDecision({ status: 'under_review' }));
    await settle();
    await save();
    expect(mockApi.decisions.update).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockApi.decisions.update.mock.calls[0])).toContain('"status":"under_review"');
  });
});
