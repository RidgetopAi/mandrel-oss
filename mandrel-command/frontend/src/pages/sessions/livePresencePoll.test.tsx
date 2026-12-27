/**
 * Sessions live presence is POLLED, not NOTIFY-driven (an earlier decision option B,
 * migration 123: heartbeat / last_activity_at / counter writes no longer emit a session NOTIFY).
 *
 * Proves, against the real `useSessions` hook + the real StreamCard renderer with the unified api
 * client mocked and fake timers:
 *   1. the live-state query re-reads on SESSIONS_CONFIG.livePollMs while the page is mounted;
 *   2. it STOPS when unmounted;
 *   3. a session whose liveness/last_activity_at changed server-side (no SSE event at all) shows its new
 *      presence state (Live -> Quiet -> LOST) after ONE poll;
 *   4. the interval is the named config value (15s), not a literal.
 * Mutation critic: remove `refetchInterval` from useSessions -> 1, 3 fail (the page never updates).
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const listMock = vi.hoisted(() => vi.fn());
vi.mock('../../api', () => ({ api: { sessions: { list: listMock } } }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));

import { useSessions, type SessionListRow } from './hooks';
import { SESSIONS_CONFIG } from './config';
import StreamCard from './StreamCard';
import { deriveStatus } from './parts';

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const base = { id: '11111111-aaaa-bbbb-cccc-000000000001', project_name: 'Proj', title: 'T', started_at: minutesAgo(600) };

const Harness: React.FC = () => {
  const { data } = useSessions({ projectId: 'p1', scope: () => ({}), enabled: true });
  return (
    <div>
      {(data ?? []).map((r) => (
        <StreamCard key={r.id} row={r} status={deriveStatus(r)} />
      ))}
    </div>
  );
};

let container: HTMLDivElement;
let root: Root | null;
let qc: QueryClient;
const text = () => (container.textContent ?? '').replace(/\s+/g, ' ');
const tick = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  listMock.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(container);
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container.remove();
  vi.useRealTimers();
});
const mount = async () => {
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    );
  });
  await tick(0); // let the first fetch resolve + render
};

describe('Sessions live-state polling', () => {
  it('the poll interval is the named 15s config value', () => {
    expect(SESSIONS_CONFIG.livePollMs).toBe(15_000);
  });

  it('polls on the named interval while mounted and stops when unmounted', async () => {
    listMock.mockResolvedValue([{ ...base, liveness: 'live', last_activity_at: minutesAgo(1) }] as SessionListRow[]);
    await mount();
    expect(listMock).toHaveBeenCalledTimes(1);

    await tick(SESSIONS_CONFIG.livePollMs - 100);
    expect(listMock).toHaveBeenCalledTimes(1); // not before the interval
    await tick(200);
    expect(listMock).toHaveBeenCalledTimes(2);
    await tick(SESSIONS_CONFIG.livePollMs);
    expect(listMock).toHaveBeenCalledTimes(3);

    act(() => root!.unmount());
    root = null;
    const after = listMock.mock.calls.length;
    await tick(SESSIONS_CONFIG.livePollMs * 4);
    expect(listMock).toHaveBeenCalledTimes(after); // stopped
  });

  it('a session whose presence changed server-side (no NOTIFY) shows the new state after one poll', async () => {
    listMock.mockResolvedValueOnce([
      { ...base, liveness: 'live', last_heartbeat_at: minutesAgo(1), last_activity_at: minutesAgo(1) },
    ] as SessionListRow[]);
    listMock.mockResolvedValueOnce([
      { ...base, liveness: 'quiet', last_heartbeat_at: minutesAgo(1), last_activity_at: minutesAgo(18) },
    ] as SessionListRow[]);
    listMock.mockResolvedValue([
      { ...base, liveness: 'lost', last_heartbeat_at: minutesAgo(12), last_activity_at: minutesAgo(30) },
    ] as SessionListRow[]);

    await mount();
    expect(container.querySelector('[data-live-state="live"]')).not.toBeNull();
    expect(text()).not.toContain('LOST');

    await tick(SESSIONS_CONFIG.livePollMs + 50); // ONE poll
    expect(container.querySelector('[data-live-state="quiet"]')).not.toBeNull();
    expect(text()).toContain('no writes for 18m — process alive');

    await tick(SESSIONS_CONFIG.livePollMs); // next poll
    expect(container.querySelector('[data-live-state="lost"]')).not.toBeNull();
    expect(text()).toContain('LOST — no heartbeat for 12m');
  });
});
