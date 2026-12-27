/**
 * SSE observable state + lifecycle ring buffer.
 *
 * WHY THIS EXISTS: the operator's Command page sat at "Not live" for 39 minutes on a focused tab
 * and nobody could say why — the badge reflected callback-set flags and the client kept no
 * record. This module holds (a) a snapshot of what the stream OBSERVABLY is (readyState,
 * last frame, last open, last error, attempts, pending reconnect) from which the badge is
 * derived, and (b) a small in-memory ring buffer of lifecycle transitions readable from the
 * console as `window.__mandrelSse` for diagnosis.
 *
 * NO CREDENTIALS: entries carry only a type, a timestamp and a short detail string. The
 * connect ticket / JWT are never recorded, and `redact` scrubs any `ticket=`/`token=`
 * value defensively before an entry is stored.
 */

export const sseDiagnosticsConfig = {
  /** Max lifecycle transitions retained; the oldest are dropped first. */
  ringBufferSize: 100,
  /** Name of the console handle installed on `window`. */
  windowHandleName: '__mandrelSse',
} as const;

export type SseLifecycleType =
  | 'start'
  | 'mint-start'
  | 'mint-failed'
  | 'connecting'
  | 'open'
  | 'frame-stall'
  | 'connect-timeout'
  | 'error'
  | 'reconnect-scheduled'
  | 'self-check-violation'
  | 'recover'
  | 'op-ignored'
  | 'op-malformed'
  | 'replay-malformed'
  | 'stop';

export type SseLifecycleEntry = { at: number; type: SseLifecycleType; detail?: string };

export type SseStreamState = 'none' | 'connecting' | 'open';

export type SseSnapshot = {
  stopped: boolean;
  stream: SseStreamState;
  /** Raw EventSource.readyState (0/1/2) or null when there is no stream. */
  readyState: number | null;
  lastFrameAt: number | null;
  lastOpenAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  /** Consecutive reconnect attempts since the last successful open. */
  attempts: number;
  reconnectPending: boolean;
  /** A ticket mint is in flight (a connect is being made). */
  minting: boolean;
};

export const initialSseSnapshot = (): SseSnapshot => ({
  stopped: true,
  stream: 'none',
  readyState: null,
  lastFrameAt: null,
  lastOpenAt: null,
  lastErrorAt: null,
  lastError: null,
  attempts: 0,
  reconnectPending: false,
  minting: false,
});

export function redact(text: string): string {
  return text.replace(/(ticket|token)=[^&\s"']+/gi, '$1=***');
}

export type SseDiagnostics = {
  record: (type: SseLifecycleType, detail?: string, now?: number) => void;
  update: (patch: Partial<SseSnapshot>) => void;
  snapshot: () => SseSnapshot;
  events: () => SseLifecycleEntry[];
  subscribe: (fn: () => void) => () => void;
  reset: () => void;
};

export function createSseDiagnostics(size: number = sseDiagnosticsConfig.ringBufferSize): SseDiagnostics {
  let buffer: SseLifecycleEntry[] = [];
  let snap = initialSseSnapshot();
  const subs = new Set<() => void>();
  const notify = () => subs.forEach((fn) => fn());
  return {
    record(type, detail, now = Date.now()) {
      buffer.push({ at: now, type, ...(detail ? { detail: redact(detail) } : {}) });
      if (buffer.length > size) buffer = buffer.slice(buffer.length - size);
    },
    update(patch) {
      snap = { ...snap, ...patch };
      notify();
    },
    snapshot: () => snap,
    events: () => buffer.slice(),
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    reset() {
      buffer = [];
      snap = initialSseSnapshot();
      notify();
    },
  };
}

/** The single per-page diagnostics instance (one SSE stream per page). */
export const sseDiagnostics = createSseDiagnostics();

if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>)[sseDiagnosticsConfig.windowHandleName] = {
    events: () => sseDiagnostics.events(),
    snapshot: () => sseDiagnostics.snapshot(),
  };
}

export type SseHealthState = 'live' | 'stalled' | 'reconnecting' | 'connecting' | 'idle' | 'stopped';

/**
 * Badge truth, derived from OBSERVABLE state — not from callback flags. Live requires an
 * OPEN stream AND a frame within `stallTimeoutMs`; an open stream gone quiet is `stalled`
 * even if no callback ever told anyone.
 */
export function deriveSseHealth(snap: SseSnapshot, now: number, stallTimeoutMs: number): SseHealthState {
  if (snap.stopped) return 'stopped';
  const ageOk = snap.lastFrameAt !== null && now - snap.lastFrameAt <= stallTimeoutMs;
  if (snap.stream === 'open' && (snap.readyState === null || snap.readyState === 1)) {
    return ageOk ? 'live' : 'stalled';
  }
  if (snap.reconnectPending) return 'reconnecting';
  if (snap.stream === 'connecting' || snap.minting) return 'connecting';
  return 'idle';
}

const age = (at: number | null, now: number) =>
  at === null ? 'never' : `${Math.max(0, Math.round((now - at) / 1000))}s ago`;

/** One-line evidence string for the badge tooltip. */
export function describeSseEvidence(snap: SseSnapshot, now: number, stallTimeoutMs: number): string {
  const state = deriveSseHealth(snap, now, stallTimeoutMs);
  return [
    `state: ${state}`,
    `last frame: ${age(snap.lastFrameAt, now)}`,
    `last open: ${age(snap.lastOpenAt, now)}`,
    `last error: ${snap.lastError ? `${snap.lastError} (${age(snap.lastErrorAt, now)})` : 'none'}`,
    `reconnect attempts: ${snap.attempts}`,
  ].join(' · ');
}
