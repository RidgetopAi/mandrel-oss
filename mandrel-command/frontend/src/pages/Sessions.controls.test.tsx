/**
 * Sessions — the manual controls are GONE (and stay gone). Mandrel opens each agent's
 * session itself (on connect, on the first content write, or through the session_start
 * tool), so the Sessions screen is read-only apart from navigation:
 *   • no "New session" button in the page header;
 *   • an expanded card (live or ended) offers "Open" and neither "Edit" nor "End session".
 *
 * Raw react-dom + React.act harness, mirroring Sessions.test.tsx. The list holds one live
 * and one ended session, and each card must render.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({
  api: {
    sessions: {
      list: vi.fn(),
      get: vi.fn(),
    },
  },
}));

const PROJECT_B = { id: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'daisy' };

const settings = vi.hoisted(() => ({ defaultProjectId: undefined as string | undefined }));
vi.mock('../contexts/ProjectContext', () => ({
  useProjectContext: () => ({ setSelectedProjectId: () => undefined,
    allProjects: [
      { id: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'riverbend' },
      { id: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'daisy' },
    ],
    loading: false,
  }),
}));
vi.mock('../hooks/useSettings', () => ({
  useSettings: () => ({ defaultProjectId: settings.defaultProjectId }),
}));

import Sessions from './Sessions';
import { api } from '../api';

const mockApi = api as unknown as {
  sessions: {
    list: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };
};

const NOW = new Date().toISOString();
const YESTERDAY = new Date(Date.now() - 1000 * 60 * 60 * 26).toISOString();

const LIVE_SESSION = {
  id: 'sess-live-0001',
  display_id: 'live-01',
  project_id: 'p-coordinator',
  project_name: 'riverbend',
  title: 'Live work',
  actor: 'coordinator',
  started_at: NOW,
  ended_at: null,
  last_activity_at: NOW,
  contexts_created: 3,
  tasks_created: 1,
  total_tokens: '1000',
};
const ENDED_SESSION = {
  id: 'sess-ended-0002',
  display_id: 'ended-02',
  project_id: 'p-daisy',
  project_name: 'daisy',
  title: 'Old work',
  actor: 'coordinator',
  started_at: YESTERDAY,
  ended_at: YESTERDAY,
  last_activity_at: YESTERDAY,
  contexts_created: 5,
  tasks_created: 2,
  total_tokens: '2000',
};

const DETAIL = {
  id: 'x',
  project_id: 'p',
  contexts: [],
  decisions: [],
  tasks: [],
  linked_commits: [],
  contexts_created: 0,
  tasks_created: 0,
  decisions_created: 0,
  files_modified_count: 0,
  total_tokens: 0,
};

function setHappy() {
  mockApi.sessions.list.mockResolvedValue([LIVE_SESSION, ENDED_SESSION]);
  // get returns a detail keyed to whichever id the card requests.
  mockApi.sessions.get.mockImplementation(async (id: string) => ({ ...DETAIL, id }));
}

let container: HTMLDivElement;
let root: Root;

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

async function mount(initialUrl = '/sessions') {
  container = document.createElement('div');
  document.body.appendChild(container);
  const client = makeClient();
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[initialUrl]}>
          <Sessions />
        </MemoryRouter>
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

function click(el: Element) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

/** First <button> in `scope` whose visible text includes `text`. */
function buttonByText(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes(text),
  ) as HTMLButtonElement | undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  settings.defaultProjectId = PROJECT_B.id;
  setHappy();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  localStorage.clear();
});

describe('Sessions — read-only controls', () => {
  it('renders a card for the live session and for the ended session', async () => {
    await mount();
    await settle();
    expect(buttonByText(container, 'Live work'), 'live card').toBeTruthy();
    expect(buttonByText(container, 'Old work'), 'ended card').toBeTruthy();
  });

  it('has no "New session" button', async () => {
    await mount();
    await settle();
    expect(buttonByText(container, 'New session')).toBeUndefined();
  });

  it('an expanded live card offers Open and neither Edit nor End session', async () => {
    await mount();
    await settle();
    const liveHead = buttonByText(container, 'Live work');
    expect(liveHead, 'the live card header should render').toBeTruthy();
    await act(async () => click(liveHead!));
    await settle();

    const liveCard = liveHead!.parentElement as HTMLElement;
    expect(buttonByText(liveCard, 'Open'), 'expanded card offers Open').toBeTruthy();
    expect(buttonByText(liveCard, 'Edit')).toBeUndefined();
    expect(buttonByText(liveCard, 'End session')).toBeUndefined();
    expect(buttonByText(container, 'End session')).toBeUndefined();
  });
});
