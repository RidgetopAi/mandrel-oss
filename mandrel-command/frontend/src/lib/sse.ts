import { QueryClient } from '@tanstack/react-query';
import { AidisDbEvent, AidisEntity } from '../types/events';
import { logger } from '../utils/logger';
import { isValidUuid } from '../utils/uuid';
import { sseConfig } from '../config/sseConfig';
import { sseDiagnostics as diag } from './sseDiagnostics';
import { SSE_ENTITY_QUERY_ROOTS, SSE_ERROR_QUERY_ROOTS } from './sseQueryKeyRoots';
import { SSE_ENTITIES, SSE_OP_EVENT_NAME } from '@mandrel/contracts';
import { createOpFrameConsumer } from './sseOpFrames';

export type SseOptions = {
  /**
   * The session JWT. Unchanged for callers ON PURPOSE — `SseContext` passes exactly what
   * it always did — but it is now used only as an `Authorization` HEADER when minting a
   * connect ticket. It never reaches the SSE URL.
   */
  token: string;
  projectId?: string;
  entities?: AidisEntity[];
  onConnect?: () => void;
  onDisconnect?: () => void;
  onError?: (error: Event) => void;
  queryClient: QueryClient;
};

export type SseHandle = {
  stop: () => void;
  unsupported?: boolean;
};

/**
 * Reconnect/backoff tunables for the ticketed SSE connect.
 *
 * These live here rather than in `config/sseConfig.ts` only because that file is outside
 * this change's ownership; they are still a NAMED config object rather than literals
 * scattered through the reconnect path (configs-not-hardcoded).
 */
/** The SSE event name for entity-less liveness frames (backend services/sse.ts 'system'). */
export const SSE_NON_ENTITY_EVENT = 'system';

export const sseReconnectConfig = {
  /** First retry delay after a dropped/failed connection. */
  baseDelayMs: 1_000,
  /** Ceiling for the exponential backoff. */
  maxDelayMs: 30_000,
  /** Random extra delay added to each retry so N tabs do not re-mint in lockstep. */
  jitterMs: 250,
  /**
   * Name of the server's periodic keep-alive event (backend `SSE_HEARTBEAT_FRAME`). It
   * MUST be a named event: `EventSource` never surfaces SSE comments (`: keep-alive`) to JS.
   */
  heartbeatEventName: 'heartbeat',
  /** The server's heartbeat interval (backend `SseService.heartbeatInterval`). */
  heartbeatIntervalMs: 15_000,
  /** Silence tolerated, in heartbeat intervals, before the stream is declared stalled. */
  stallHeartbeatMultiple: 3,
  /** Abort a ticket mint that has not answered in this long; a hung mint is a failure. */
  mintTimeoutMs: 10_000,
  /**
   * A new EventSource that has not reached OPEN within this long is dropped and re-minted.
   * Chrome tolerates a CONNECTING request with no headers and no error indefinitely.
   */
  connectTimeoutMs: 20_000,
  /** Period of the self-check that enforces the liveness invariant. */
  selfCheckIntervalMs: 10_000,
  /**
   * How far past its due time a pending reconnect / mint / connect may run before the
   * self-check declares its timer LOST (throttled or dropped) rather than merely pending.
   */
  overdueGraceMs: 5_000,
} as const;

/** Silence window after which an open stream is treated as stalled and re-minted. */
export const sseStallTimeoutMs =
  sseReconnectConfig.heartbeatIntervalMs * sseReconnectConfig.stallHeartbeatMultiple;

/** Shape of POST /api/events/ticket's success envelope, narrowed to what we read. */
type TicketResponse = { data?: { ticket?: string } };

/**
 * Resolve the API origin the same way every other caller in this file does: an absolute
 * VITE_API_URL wins, otherwise same-origin (empty base → a relative `/api/...`).
 */
function resolveApiBase(): string {
  const configuredApiUrl = import.meta.env.VITE_API_URL;
  return configuredApiUrl && /^https?:\/\//i.test(configuredApiUrl)
    ? configuredApiUrl.replace(/\/api$/, '')
    : '';
}

/**
 * Exchange the session JWT for a single-use SSE connect ticket.
 *
 * THE JWT TRAVELS IN A HEADER HERE, AND ONLY HERE. That is the entire point of the
 * endpoint: `EventSource` cannot set headers, so the credential that used to ride in the
 * SSE URL (`?token=<jwt>`, and therefore into access logs, browser history and Referer)
 * is replaced by an opaque handle that is spent on first use and dead within seconds.
 */
export async function mintSseTicket(token: string, apiBase = resolveApiBase()): Promise<string> {
  // A hung mint would suspend connect() forever; AbortController + setTimeout (not AbortSignal.timeout) works on older browsers.
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), sseReconnectConfig.mintTimeoutMs);
  try {
    // one-http-client-exception: SSE ticket mint carries the JWT by design and is mocked as global fetch by the SSE tests
    const res = await fetch(`${apiBase}/api/events/ticket`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });

    if (!res.ok) {
      throw new Error(`SSE ticket mint failed with HTTP ${res.status}`);
    }

    const body = (await res.json()) as TicketResponse;
    const ticket = body?.data?.ticket;
    if (!ticket) {
      throw new Error('SSE ticket mint returned no ticket');
    }
    return ticket;
  } finally {
    clearTimeout(abortTimer);
  }
}

export function startSse(options: SseOptions): SseHandle {
  const { token, projectId, entities, onConnect, onDisconnect, onError, queryClient } = options;

  // Check browser support
  if (!('EventSource' in window)) {
    logger.warn('SSE not supported by browser');
    return { stop: () => {}, unsupported: true };
  }

  // Build the NON-CREDENTIAL query params once; the ticket is appended per connect
  // attempt because each attempt needs a fresh, unspent one.
  //
  // Defense in depth: only attach projectId when it is a real UUID. The backend SSE route
  // rejects a non-UUID projectId with a 400 ("Invalid project ID format"), which surfaces
  // as repeated "SSE connection error". A corrupt/synthetic id is dropped here so the
  // stream opens unfiltered rather than failing closed.
  const baseParams = new URLSearchParams();
  if (projectId && isValidUuid(projectId)) {
    baseParams.set('projectId', projectId);
  } else if (projectId) {
    logger.warn('Dropping non-UUID projectId from SSE subscription:', projectId);
  }
  if (entities?.length) baseParams.set('entities', entities.join(','));

  const apiBase = resolveApiBase();

  let stopped = false;
  let es: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  // True once a stream has opened at least once; an open after that is a RECONNECT.
  let hasOpened = false;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let selfCheckTimer: ReturnType<typeof setInterval> | null = null;
  let minting = false;
  // Bumped whenever the self-check supersedes an in-flight connect, so a late mint result
  // from the superseded attempt cannot open a second stream.
  let connectGen = 0;
  let mintStartedAt = 0;
  let reconnectDueAt = 0;
  let connectDueAt = 0;
  let streamOpen = false;
  let lastFrameAt: number | null = null;

  const publish = () => {
    diag.update({
      stopped,
      stream: es ? (streamOpen ? 'open' : 'connecting') : 'none',
      readyState: es && typeof es.readyState === 'number' ? es.readyState : null,
      lastFrameAt,
      attempts: attempt,
      reconnectPending: reconnectTimer !== null,
      minting,
    });
  };

  // Per-CONNECTION coalescing state (deliberately NOT module-global): the
  // windows live and die with this SSE connection, so a stopped/reconnected
  // stream starts clean and separate connections never share/leak windows. Keyed
  // by entity so a burst of `contexts` events cannot starve a `tasks` event.
  const invalidationWindows = new Map<string, CoalesceState>();

  const openInvalidationWindow = (key: string) => {
    const timer = setTimeout(() => {
      const state = invalidationWindows.get(key);
      if (state && state.pending) {
        const evt = state.pending;
        state.pending = null;
        // Trailing edge: flush the most recent suppressed event, then keep the
        // window open so sustained load stays throttled to ~one refetch per
        // window (rather than resuming per-event invalidation).
        invalidateCachesForEvent(evt, queryClient);
        openInvalidationWindow(key);
      } else {
        invalidationWindows.delete(key);
      }
    }, sseConfig.invalidationDebounceMs);
    invalidationWindows.set(key, { timer, pending: null });
  };

  // Leading-edge coalescer: the first event of a burst invalidates immediately
  // (UI stays responsive to a real change); further same-entity events inside
  // the window are collapsed into at most one trailing invalidation. This bounds
  // a storm of N same-entity events to at most one refetch per window instead of
  // N — the fix for the Contexts page flashing (a past incident single-flight).
  const scheduleInvalidation = (evt: AidisDbEvent) => {
    const key = evt.entity;
    const existing = invalidationWindows.get(key);
    if (!existing) {
      invalidateCachesForEvent(evt, queryClient);
      openInvalidationWindow(key);
    } else {
      existing.pending = evt;
    }
  };

  const ops = createOpFrameConsumer(queryClient, scheduleInvalidation);

  // Generic event handler for all entity types
  const handleEvent = (e: MessageEvent) => {
    try {
      const payload: AidisDbEvent = JSON.parse(e.data);
      logger.log('SSE event received:', payload);
      // Coalesce bursts of same-entity events so a storm cannot thrash the UI
      // into constant refetch/flashing (a past incident single-flight).
      scheduleInvalidation(payload);
    } catch (err) {
      logger.error('Failed to parse SSE event:', err);
    }
  };

  /**
   * RECONNECT IS OURS NOW, and it has to be.
   *
   * `EventSource` reconnects by re-requesting THE SAME URL. A connect ticket is
   * single-use, so its built-in retry would replay a spent ticket and 401 forever. So on
   * any error we close the stream ourselves and schedule a fresh attempt, which mints a
   * NEW ticket. Exponential backoff with jitter keeps a backend outage from turning every
   * open tab into a mint loop.
   */
  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(
      sseReconnectConfig.baseDelayMs * 2 ** attempt,
      sseReconnectConfig.maxDelayMs
    ) + Math.floor(Math.random() * sseReconnectConfig.jitterMs);
    attempt += 1;
    reconnectDueAt = Date.now() + delay;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      publish();
      void connect();
    }, delay);
    diag.record('reconnect-scheduled', `attempt ${attempt} in ${delay}ms`);
    publish();
  };

  const clearStallTimer = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  const clearConnectTimer = () => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };

  const dropStream = (source: EventSource) => {
    clearStallTimer();
    clearConnectTimer();
    source.close();
    if (es === source) {
      es = null;
      streamOpen = false;
    }
    publish();
  };

  const markFrame = () => {
    lastFrameAt = Date.now();
    publish();
  };

  // Liveness watchdog: every frame (event or heartbeat) re-arms it. If the window elapses
  // with no frame the stream is half-open/stalled and EventSource will never tell us.
  const armStallTimer = (source: EventSource) => {
    clearStallTimer();
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (stopped || es !== source) return;
      logger.warn('SSE stream stalled (no frame within watchdog window); reconnecting');
      diag.record('frame-stall', 'no frame within stall window');
      dropStream(source);
      onDisconnect?.();
      scheduleReconnect();
    }, sseStallTimeoutMs);
  };

  const connect = async () => {
    if (stopped) return;

    const gen = ++connectGen;
    let ticket: string;
    minting = true;
    mintStartedAt = Date.now();
    diag.record('mint-start');
    publish();
    try {
      ticket = await mintSseTicket(token, apiBase);
    } catch (err) {
      if (gen !== connectGen) return;
      logger.error('SSE ticket mint failed:', err);
      minting = false;
      diag.update({ lastErrorAt: Date.now(), lastError: 'ticket mint failed' });
      diag.record('mint-failed', err instanceof Error ? err.message : undefined);
      scheduleReconnect();
      return;
    }
    if (gen !== connectGen) return;
    minting = false;

    // The await above is a suspension point: `stop()` may have been called while the mint
    // was in flight. Without this the handle would leak a live EventSource.
    if (stopped) return;

    const params = new URLSearchParams(baseParams);
    params.set('ticket', ticket);
    const replayCursor = ops.cursor();
    if (replayCursor) params.set('lastEventId', replayCursor);
    const url = `${apiBase}/api/events?${params.toString()}`;

    // The ticket is short-lived and single-use, but it is still a credential — keep it out
    // of the console the same way the JWT used to be kept out.
    logger.log('Starting SSE connection:', {
      projectId,
      entities,
      url: url.replace(/ticket=[^&]+/, 'ticket=***'),
    });

    const source = new EventSource(url);
    es = source;
    streamOpen = false;
    diag.record('connecting');
    publish();

    // Connect-phase watchdog: a stream that never reaches OPEN (and never errors) is
    // dropped and re-minted. The stall timer below only starts at onopen.
    clearConnectTimer();
    connectDueAt = Date.now() + sseReconnectConfig.connectTimeoutMs;
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (stopped || es !== source || streamOpen) return;
      logger.warn('SSE connect timed out before OPEN; reconnecting');
      diag.update({ lastErrorAt: Date.now(), lastError: 'connect timeout' });
      diag.record('connect-timeout');
      dropStream(source);
      onDisconnect?.();
      scheduleReconnect();
    }, sseReconnectConfig.connectTimeoutMs);

    [...SSE_ENTITIES, SSE_OP_EVENT_NAME, SSE_NON_ENTITY_EVENT].forEach(name => {
      source.addEventListener(name, (e: MessageEvent) => {
        armStallTimer(source);
        markFrame();
        // `system` frames are liveness (they carry NO `entity`), except the replay frame.
        if (name === SSE_NON_ENTITY_EVENT) return ops.onSystem(e.data);
        if (name === SSE_OP_EVENT_NAME) return ops.onOp(e.data);
        handleEvent(e);
      });
    });
    source.addEventListener(sseReconnectConfig.heartbeatEventName, () => {
      armStallTimer(source);
      markFrame();
    });

    source.onopen = () => {
      logger.log('SSE connection opened');
      attempt = 0; // a successful open resets the backoff
      clearConnectTimer();
      streamOpen = true;
      lastFrameAt = Date.now(); // an open stream is a fresh sign of life
      diag.update({ lastOpenAt: lastFrameAt });
      diag.record('open', hasOpened ? 'reconnect' : 'first');
      publish();
      armStallTimer(source);
      // Refetch the roots a reconnect cannot trust the replay for (all of them today).
      ops.onOpen(hasOpened);
      hasOpened = true;
      onConnect?.();
    };

    source.onerror = (err) => {
      logger.error('SSE connection error:', err);
      diag.update({ lastErrorAt: Date.now(), lastError: 'stream error' });
      diag.record('error');

      // Trigger invalidation as a safety net while we are disconnected.
      for (const root of SSE_ERROR_QUERY_ROOTS) {
        queryClient.invalidateQueries({ queryKey: root });
      }

      onError?.(err);

      // Take over the retry: close, then re-mint. See scheduleReconnect above.
      dropStream(source);
      scheduleReconnect();
    };
  };

  /**
   * Self-check: enforce "not stopped ⇒ (stream OPEN and a frame within the stall window)
   * OR a reconnect/mint is pending". Recovery is timer-driven everywhere else, and a lost
   * or throttled timer (or a path that drops the stream without scheduling anything) left
   * the client with no stream, no timer and no retry. On violation: drop everything and
   * reconnect AT ONCE (no backoff wait).
   */
  const selfCheck = (reason: string) => {
    if (stopped) return;
    const now = Date.now();
    const streamHealthy =
      es !== null &&
      streamOpen &&
      !(typeof es.readyState === 'number' && es.readyState === 2) &&
      lastFrameAt !== null &&
      now - lastFrameAt <= sseStallTimeoutMs;
    // "Pending" only counts while it is not OVERDUE: a timer that should have fired long
    // ago is lost, and trusting it is exactly how the client sat dead for 39 minutes.
    const grace = sseReconnectConfig.overdueGraceMs;
    const reconnectPending = reconnectTimer !== null && now <= reconnectDueAt + grace;
    const mintPending =
      minting && now <= mintStartedAt + sseReconnectConfig.mintTimeoutMs + grace;
    const connecting =
      es !== null && !streamOpen && connectTimer !== null && now <= connectDueAt + grace;
    if (streamHealthy || reconnectPending || mintPending || connecting) return;

    logger.warn(`SSE self-check violation (${reason}); reconnecting now`);
    diag.record('self-check-violation', reason);
    if (es) dropStream(es);
    clearStallTimer();
    clearConnectTimer();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    onDisconnect?.();
    diag.record('recover', reason);
    publish();
    void connect();
  };

  const onFocus = () => selfCheck('window focus');
  const onVisibility = () => {
    if (document.visibilityState === 'visible') selfCheck('visibility visible');
  };
  const onOnline = () => selfCheck('window online');
  window.addEventListener('focus', onFocus);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibility);
  selfCheckTimer = setInterval(() => selfCheck('interval'), sseReconnectConfig.selfCheckIntervalMs);

  diag.reset();
  diag.record('start');
  publish();
  void connect();

  function stop() {
    logger.log('Stopping SSE connection');
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    // Clear any pending trailing-invalidation timers so a stopped connection
    // leaves nothing scheduled.
    invalidationWindows.forEach((state) => clearTimeout(state.timer));
    invalidationWindows.clear();
    ops.dispose();
    clearStallTimer();
    clearConnectTimer();
    if (selfCheckTimer) clearInterval(selfCheckTimer);
    selfCheckTimer = null;
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibility);
    es?.close();
    es = null;
    streamOpen = false;
    diag.record('stop');
    publish();
    onDisconnect?.();
  }

  return { stop };
}

/**
 * Per-entity coalescing state (one entry per entity, per connection). An open
 * window means "we invalidated for this entity recently"; `pending` holds the
 * latest event that arrived during the window (collapsed into a single trailing
 * invalidation when the window closes).
 */
type CoalesceState = {
  timer: ReturnType<typeof setTimeout>;
  pending: AidisDbEvent | null;
};

/**
 * Map database events to React Query cache invalidations
 */
function invalidateCachesForEvent(evt: AidisDbEvent, queryClient: QueryClient) {
  const roots = SSE_ENTITY_QUERY_ROOTS[evt.entity];
  if (!roots) {
    logger.warn('Unknown entity type for cache invalidation:', evt.entity);
    return;
  }
  for (const root of roots) {
    queryClient.invalidateQueries({ queryKey: root });
  }
  // Non-React-Query consumers (imperative fetches) react to window events. The Sessions
  // page's active-session list is fetched directly and would otherwise show a stale
  // frame when a session is started/ended out-of-band (e.g. by an MCP agent).
  if (evt.entity === 'tasks') {
    window.dispatchEvent(new CustomEvent('aidis:task-update', { detail: evt }));
  } else if (evt.entity === 'sessions') {
    window.dispatchEvent(new CustomEvent('aidis:session-update', { detail: evt }));
  }
}
