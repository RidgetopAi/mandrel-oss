/**
 * Live / Quiet / LOST rendering. The server decides the
 * state (backend config/sessionLiveness.ts); this pins that the Sessions page GROUPS all
 * three under Live and RENDERS each one's marker: ♥ age, the quiet badge, the LOST warning.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('./hooks', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./hooks');
  return {
    ...actual,
    useSessionDetail: () => ({ data: undefined, isLoading: false, error: null }),
  };
});
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));

import StreamCard from './StreamCard';
import { deriveStatus, deriveLiveState, groupByStatus } from './parts';
import type { SessionListRow } from './hooks';

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const row = (over: Partial<SessionListRow>): SessionListRow => ({
  id: '11111111-aaaa-bbbb-cccc-000000000001',
  project_name: 'Proj',
  title: 'T',
  started_at: minutesAgo(600),
  ...over,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const render = (r: SessionListRow) => {
  act(() => root.render(<StreamCard row={r} status={deriveStatus(r)} />));
  return (container.textContent ?? '').replace(/\s+/g, ' ');
};

describe('grouping: quiet and lost are Live-section states', () => {
  it('derives status live for live/quiet/lost, dormant for dormant, ended for ended', () => {
    expect(deriveStatus(row({ liveness: 'live' }))).toBe('live');
    expect(deriveStatus(row({ liveness: 'quiet' }))).toBe('live');
    expect(deriveStatus(row({ liveness: 'lost', last_activity_at: minutesAgo(600) }))).toBe('live');
    expect(deriveStatus(row({ liveness: 'dormant' }))).toBe('dormant');
    expect(deriveStatus(row({ liveness: 'ended', ended_at: minutesAgo(1) }))).toBe('ended');
  });
  it('a LOST row lands in the live group, not dormant', () => {
    const r = row({ liveness: 'lost', last_activity_at: minutesAgo(600) });
    const g = groupByStatus([{ row: r, status: deriveStatus(r) }]);
    expect(g.live).toHaveLength(1);
    expect(g.dormant).toHaveLength(0);
    expect(deriveLiveState(r)).toBe('lost');
  });
  it('legacy rows without liveness keep the activity rule', () => {
    expect(deriveStatus(row({ last_activity_at: minutesAgo(1) }))).toBe('live');
    expect(deriveStatus(row({ last_activity_at: minutesAgo(600) }))).toBe('dormant');
  });
});

describe('card markers', () => {
  it('LIVE shows ♥ <age> ago', () => {
    const t = render(row({ liveness: 'live', last_heartbeat_at: minutesAgo(2), last_activity_at: minutesAgo(1) }));
    expect(t).toContain('♥ 2m ago');
    expect(t).not.toContain('LOST');
    expect(container.querySelector('[data-live-state="live"]')).not.toBeNull();
  });
  it('QUIET shows its badge', () => {
    const t = render(row({ liveness: 'quiet', last_heartbeat_at: minutesAgo(1), last_activity_at: minutesAgo(18) }));
    expect(t).toContain('no writes for 18m — process alive');
    expect(t).toContain('♥ 1m ago');
    expect(container.querySelector('[data-live-state="quiet"]')).not.toBeNull();
  });
  it('LOST shows the warning', () => {
    const t = render(row({ liveness: 'lost', last_heartbeat_at: minutesAgo(12), last_activity_at: minutesAgo(30) }));
    expect(t).toContain('LOST — no heartbeat for 12m');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.querySelector('[data-live-state="lost"]')).not.toBeNull();
  });
  it('CONNECTED-ONLY shows ♥ and "connected · no writes yet"', () => {
    const r = row({ liveness: 'live', creation_reason: 'connect', last_heartbeat_at: minutesAgo(0), context_count: 0, task_count: 0, decision_count: 0 });
    const t = render(r);
    expect(t).toContain('connected · no writes yet');
    expect(t).toContain('♥');
    expect(container.querySelector('[data-testid="connected-only-badge"]')).not.toBeNull();
  });
  it('a connect-born session that has written reads normally; other reasons never claim "connected"', () => {
    expect(render(row({ liveness: 'live', creation_reason: 'connect', last_heartbeat_at: minutesAgo(1), context_count: 3 }))).not.toContain('connected · no writes yet');
    expect(render(row({ liveness: 'live', creation_reason: 'automatic-write', last_heartbeat_at: minutesAgo(1), context_count: 0 }))).not.toContain('connected · no writes yet');
  });
});
