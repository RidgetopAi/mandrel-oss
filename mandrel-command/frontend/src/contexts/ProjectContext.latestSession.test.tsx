/**
 * ProjectContext — the fallback reads ONE row, never the whole session list
 * (mandrel-refactor W1.3, Track D D-1).
 *
 * THE PROBLEM: this app-wide provider fetched EVERY session (a count subquery per row,
 * refetched on every session event) only to pick the newest session's project as its
 * durable fallback — 19% of prod DB time. It must now call the one-row latest-session
 * endpoint and must NEVER call the full list.
 *
 * SEAM: the HTTP layer (`../api`) and the generated service are mocked; the REAL
 * ProjectProvider, the REAL react-query hooks and the REAL fallback resolution run.
 * Raw react-dom + React.act (this repo has no @testing-library).
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const OLDER = {
  id: 'aaaaaaaa-1111-4111-8111-111111111111',
  name: 'Older activity',
  status: 'active',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  last_activity: '2026-06-01T00:00:00.000Z',
};
const NEWER = {
  id: 'bbbbbbbb-2222-4222-8222-222222222222',
  name: 'Newer activity',
  status: 'active',
  created_at: '2026-01-02T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
  last_activity: '2026-06-09T00:00:00.000Z',
};

const spies = vi.hoisted(() => ({
  list: vi.fn(),
  latestSession: vi.fn(),
  getProjectsSessionsAll: vi.fn(),
  allSessions: vi.fn(),
}));

vi.mock('./AuthContext', () => ({
  useAuthContext: () => ({ isAuthenticated: true, isLoading: false }),
}));
vi.mock('../hooks/useSettings', () => ({ useSettings: () => ({ defaultProjectId: undefined }) }));
vi.mock('../hooks/useErrorHandler', () => ({
  useErrorHandler: () => ({
    error: null,
    clearError: vi.fn(),
    hasError: false,
    withErrorHandling: (fn: (...a: unknown[]) => unknown) => fn,
  }),
}));
vi.mock('../api/generated', () => ({
  ProjectsService: { getProjectsSessionsAll: spies.getProjectsSessionsAll },
  SessionsService: {},
}));
vi.mock('../api', () => ({
  api: {
    projects: {
      list: spies.list,
      latestSession: spies.latestSession,
      allSessions: spies.allSessions,
    },
  },
}));

import { ProjectProvider, useProjectContext } from './ProjectContext';
import { resetProjectSelection } from '../stores/projectSelectionStore';
import { __resetRememberedAmbientProject } from '../api/http/projectHeaders';

let currentId: string | undefined;
const Probe: React.FC = () => {
  currentId = useProjectContext().currentProject?.id;
  return null;
};

let container: HTMLDivElement;
let root: Root;

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={client}>
        <ProjectProvider>
          <Probe />
        </ProjectProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 6; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

beforeEach(() => {
  Object.values(spies).forEach((s) => s.mockReset());
  spies.list.mockResolvedValue([OLDER, NEWER]);
  spies.getProjectsSessionsAll.mockResolvedValue({ data: { sessions: [], total: 0 } });
  spies.allSessions.mockResolvedValue([]);
  currentId = undefined;
  localStorage.clear();
  localStorage.setItem('aidis_user', JSON.stringify({ id: 'u-alice', username: 'alice' }));
  resetProjectSelection();
  __resetRememberedAmbientProject();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  localStorage.clear();
});

describe('ProjectContext — one-row latest-session fallback', () => {
  it('never requests the full session list; requests the latest-session endpoint exactly once', async () => {
    spies.latestSession.mockResolvedValue({
      project_id: OLDER.id,
      project_name: OLDER.name,
      started_at: '2026-06-10T00:00:00.000Z',
    });

    await mount();

    expect(spies.getProjectsSessionsAll).not.toHaveBeenCalled();
    expect(spies.allSessions).not.toHaveBeenCalled();
    expect(spies.latestSession).toHaveBeenCalledTimes(1);
  });

  it("uses the latest session's project as the fallback (beats most-recent activity)", async () => {
    // NEWER has the later last_activity, so without the session rung it would win.
    spies.latestSession.mockResolvedValue({
      project_id: OLDER.id,
      project_name: OLDER.name,
      started_at: '2026-06-10T00:00:00.000Z',
    });

    await mount();

    expect(currentId).toBe(OLDER.id);
  });

  it('falls back to most-recent activity when there is no latest session', async () => {
    spies.latestSession.mockResolvedValue(null);

    await mount();

    expect(currentId).toBe(NEWER.id);
    expect(spies.getProjectsSessionsAll).not.toHaveBeenCalled();
  });
});
