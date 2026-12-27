/** SseProvider opens the app stream with no entity filter, so link op frames reach it. */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const hoisted = vi.hoisted(() => ({ startSse: vi.fn(), token: 'test-token' as string | null }));

vi.mock('../lib/sse', async (importActual) => ({
  ...(await importActual<typeof import('../lib/sse')>()),
  startSse: hoisted.startSse,
}));
vi.mock('./AuthContext', () => ({ useAuthContext: () => ({ token: hoisted.token }) }));

import { SseProvider } from './SseContext';

let container: HTMLDivElement;
let root: Root;

async function mount() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SseProvider>
          <span />
        </SseProvider>
      </QueryClientProvider>
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  hoisted.startSse.mockReset().mockReturnValue({ stop: vi.fn() });
  hoisted.token = 'test-token';
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

describe('SseProvider', () => {
  test('starts the stream with the token and no entities option', async () => {
    await mount();
    expect(hoisted.startSse).toHaveBeenCalledTimes(1);
    const options = hoisted.startSse.mock.calls[0][0];
    expect(options.token).toBe('test-token');
    expect('entities' in options).toBe(false);
    expect(options.entities).toBeUndefined();
  });

  test('starts no stream without a token', async () => {
    hoisted.token = null;
    await mount();
    expect(hoisted.startSse).not.toHaveBeenCalled();
  });
});
