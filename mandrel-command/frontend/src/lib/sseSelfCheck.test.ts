import { QueryClient } from '@tanstack/react-query';
import { startSse, sseReconnectConfig, sseStallTimeoutMs } from './sse';
import {
  sseDiagnostics,
  deriveSseHealth,
  describeSseEvidence,
  createSseDiagnostics,
  sseDiagnosticsConfig,
} from './sseDiagnostics';
import { indicatorState } from '../components/shell/SseIndicator';

// The recovery case below describes the UNCOVERED path (every root refetches at open), so the
// covered list is pinned empty here; the covered path is tested in sseOpFrames.test.ts.
vi.mock('../config/sseReplayCovered', async (importActual) => ({
  ...(await importActual<typeof import('../config/sseReplayCovered')>()),
  SSE_REPLAY_COVERED_ENTITIES: [],
}));

// connect watchdog, self-check invariant, recovery invalidation, evidence.
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 0;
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
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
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

describe('SSE self-check, connect watchdog and evidence', () => {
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
    let n = 0;
    fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { ticket: `secret-ticket-${++n}` } }),
    }));
    (globalThis as any).fetch = fetchMock;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).fetch;
    (window as any).EventSource = originalEventSource;
    vi.restoreAllMocks();
  });

  it('connect watchdog: a stream that never opens nor errors is dropped and re-minted', async () => {
    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    const first = FakeEventSource.instances[0];
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(sseReconnectConfig.connectTimeoutMs - 1);
    expect(first.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(first.closed).toBe(true);

    vi.advanceTimersByTime(maxBackoff);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.instances).toHaveLength(2);
    handle.stop();
  });

  it('interval self-check recovers a lost reconnect timer with no stream', async () => {
    const realSetTimeout = globalThis.setTimeout;
    let swallow = false;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...a: any[]) => {
      // Simulate a lost/throttled reconnect timer: the backoff timer never fires.
      if (swallow && ms !== undefined && ms >= sseReconnectConfig.baseDelayMs && ms <= maxBackoff) {
        return 0 as any;
      }
      return realSetTimeout(fn, ms, ...a);
    }) as any);

    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    FakeEventSource.instances[0].open();
    swallow = true;
    FakeEventSource.instances[0].onerror?.(new Event('error'));
    swallow = false;
    expect(FakeEventSource.instances[0].closed).toBe(true);

    // Without a self-check this stays dead forever: no stream, a (lost) timer, no retry.
    vi.advanceTimersByTime(sseReconnectConfig.selfCheckIntervalMs * 2);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.instances).toHaveLength(2);
    handle.stop();
  });

  it('a stale stream reconnects immediately on visibility→visible (no backoff wait)', async () => {
    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    const first = FakeEventSource.instances[0];
    first.open();

    // Throttled background tab: wall clock advances, no timer ever ran.
    vi.setSystemTime(Date.now() + sseStallTimeoutMs + 1_000);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();

    expect(first.closed).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2); // zero timer advance: immediate
    expect(FakeEventSource.instances).toHaveLength(2);
    handle.stop();
  });

  it('a stale stream reconnects immediately on window focus', async () => {
    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    FakeEventSource.instances[0].open();
    vi.setSystemTime(Date.now() + sseStallTimeoutMs + 1_000);
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    handle.stop();
  });

  it('never touches a healthy stream (interval, focus, visibility, online)', async () => {
    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    const es = FakeEventSource.instances[0];
    es.open();
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(sseReconnectConfig.heartbeatIntervalMs);
      es.emit(sseReconnectConfig.heartbeatEventName);
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    }
    await flush();
    expect(es.closed).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(1);
    handle.stop();
  });

  it('invalidates the tasks and sessions queries on recovery (reconnect after first open)', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const handle = startSse({ token: 'jwt', queryClient: qc });
    await flush();
    FakeEventSource.instances[0].open();
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['sessions'] }); // first open: nothing stale yet

    vi.advanceTimersByTime(sseStallTimeoutMs);
    vi.advanceTimersByTime(maxBackoff);
    await flush();
    FakeEventSource.instances[1].open();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['tasks'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['sessions'] });
    handle.stop();
  });

  it('badge is derived from observable state: Live fresh, Not live stale; tooltip shows evidence', async () => {
    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    FakeEventSource.instances[0].open();
    const t0 = Date.now();
    const fresh = sseDiagnostics.snapshot();
    expect(deriveSseHealth(fresh, t0 + 1_000, sseStallTimeoutMs)).toBe('live');
    const live = indicatorState({
      apiUnreachable: false,
      isSupported: true,
      isConnected: deriveSseHealth(fresh, t0 + 1_000, sseStallTimeoutMs) === 'live',
      evidence: describeSseEvidence(fresh, t0 + 1_000, sseStallTimeoutMs),
    });
    expect(live.label).toBe('Live');

    const lateNow = t0 + sseStallTimeoutMs + 5_000;
    expect(deriveSseHealth(fresh, lateNow, sseStallTimeoutMs)).toBe('stalled');
    const stale = indicatorState({
      apiUnreachable: false,
      isSupported: true,
      isConnected: false,
      evidence: describeSseEvidence(fresh, lateNow, sseStallTimeoutMs),
    });
    expect(stale.label).toBe('Not live');
    for (const part of ['state: stalled', 'last frame:', 'last open:', 'last error:', 'reconnect attempts:']) {
      expect(stale.title).toContain(part);
    }
    handle.stop();
  });

  it('ring buffer records open / stall / reconnect, redacts the ticket, and is bounded', async () => {
    const handle = startSse({ token: 'jwt', queryClient });
    await flush();
    FakeEventSource.instances[0].open();
    vi.advanceTimersByTime(sseStallTimeoutMs);
    vi.advanceTimersByTime(maxBackoff);
    await flush();
    const types = sseDiagnostics.events().map(e => e.type);
    expect(types).toEqual(expect.arrayContaining(['open', 'frame-stall', 'reconnect-scheduled', 'connecting']));
    expect(JSON.stringify(sseDiagnostics.events())).not.toContain('secret-ticket');
    expect(JSON.stringify(sseDiagnostics.events())).not.toContain('jwt');
    expect(typeof (window as any)[sseDiagnosticsConfig.windowHandleName].events).toBe('function');
    handle.stop();

    const small = createSseDiagnostics(3);
    for (let i = 0; i < 10; i++) small.record('error', `n${i} ticket=abc123`);
    expect(small.events()).toHaveLength(3);
    expect(small.events()[2].detail).toBe('n9 ticket=***');
  });
});
