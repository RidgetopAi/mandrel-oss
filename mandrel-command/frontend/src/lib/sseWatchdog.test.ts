import { QueryClient } from '@tanstack/react-query';
import { startSse, sseReconnectConfig, sseStallTimeoutMs } from './sse';

// stall watchdog + mint timeout.
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  closed = false;
  listeners = new Map<string, Array<(e: MessageEvent) => void>>();
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(t: string, l: (e: MessageEvent) => void) {
    this.listeners.set(t, [...(this.listeners.get(t) ?? []), l]);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.(new Event('open'));
  }
  emit(name: string, data = '{}') {
    this.listeners.get(name)?.forEach(l => l(new MessageEvent(name, { data })));
  }
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const maxBackoff = sseReconnectConfig.baseDelayMs + sseReconnectConfig.jitterMs + 1;

describe('SSE liveness watchdog and mint timeout', () => {
  let fetchMock: any;
  let originalEventSource: any;
  const queryClient = new QueryClient();

  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    originalEventSource = (window as any).EventSource;
    (window as any).EventSource = FakeEventSource;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).fetch;
    (window as any).EventSource = originalEventSource;
    vi.restoreAllMocks();
  });

  const okFetch = () => {
    let n = 0;
    fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { ticket: `t-${++n}` } }),
    }));
    (globalThis as any).fetch = fetchMock;
  };

  it('closes a silent stream after the stall window and mints a fresh ticket', async () => {
    okFetch();
    const onDisconnect = vi.fn();
    const handle = startSse({ token: 'jwt', queryClient, onDisconnect });
    await flush();
    const first = FakeEventSource.instances[0];
    first.open();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(sseStallTimeoutMs - 1);
    expect(first.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(first.closed).toBe(true);
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(maxBackoff);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.instances).toHaveLength(2);
    handle.stop();
  });

  it('never tears down a stream that keeps receiving heartbeats', async () => {
    okFetch();
    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    const es = FakeEventSource.instances[0];
    es.open();
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(sseReconnectConfig.heartbeatIntervalMs);
      es.emit(sseReconnectConfig.heartbeatEventName);
    }
    await flush();
    expect(es.closed).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it('aborts a hung ticket mint and retries after timeout + backoff', async () => {
    fetchMock = vi.fn((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })
    );
    (globalThis as any).fetch = fetchMock;
    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(sseReconnectConfig.mintTimeoutMs);
    await flush();
    vi.advanceTimersByTime(maxBackoff);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.instances).toHaveLength(0);
    handle.stop();
  });
});
