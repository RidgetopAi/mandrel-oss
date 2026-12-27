import React, { createContext, useContext, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuthContext } from './AuthContext';
import { startSse, SseHandle, sseStallTimeoutMs } from '../lib/sse';
import { sseDiagnostics, deriveSseHealth, describeSseEvidence } from '../lib/sseDiagnostics';
import { logger } from '../utils/logger';

interface SseContextValue {
  isConnected: boolean;
  isSupported: boolean;
  /** One-line evidence (state, last frame age, last open, last error, attempts) for the badge tooltip. */
  evidence?: string;
}

/** How often the badge re-derives from observable state so a quiet stream ages into "Not live". */
const BADGE_REFRESH_MS = 5_000;

const SseContext = createContext<SseContextValue>({
  isConnected: false,
  isSupported: true
});

export const useSseContext = () => useContext(SseContext);

export const SseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { token } = useAuthContext();
  const queryClient = useQueryClient();
  const [, setCallbackConnected] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [, setVersion] = useState(0);
  const setIsConnected = setCallbackConnected;

  // The badge is DERIVED from observable stream state (readyState + last-frame age +
  // pending reconnect), not from the callback flags above.
  useEffect(() => {
    const unsub = sseDiagnostics.subscribe(() => {
      setNow(Date.now());
      setVersion((v) => v + 1);
    });
    const tick = setInterval(() => setNow(Date.now()), BADGE_REFRESH_MS);
    return () => {
      unsub();
      clearInterval(tick);
    };
  }, []);
  const snap = sseDiagnostics.snapshot();
  const isConnected = !!token && deriveSseHealth(snap, now, sseStallTimeoutMs) === 'live';
  const evidence = describeSseEvidence(snap, now, sseStallTimeoutMs);
  const [isSupported, setIsSupported] = useState(true);

  useEffect(() => {
    if (!token) {
      setIsConnected(false);
      return;
    }

    // No `entities` option: an entity-filtered stream never receives link op frames, and
    // links change what the covered pages show.
    // ── UNFILTERED ON PURPOSE (an earlier epic §A3) ───────────────────────────────────
    // This used to filter on the ambient `currentProject.id`. That was correct only
    // while the ambient project was also the project every page displayed. It no longer
    // is: the ambient scope is PINNED to the user's default, while each page picks its
    // own project. A filtered stream would therefore deliver live invalidations for the
    // DEFAULT project only — so every page pointed anywhere else would silently stop
    // updating. No error, no reconnect, just stale lists: the failure mode that gets
    // reported months later as "the app is flaky".
    //
    // The alternative (per-page subscription keys) means a subscription whose lifetime
    // is a page's mount, N of them for a page with several scoped panels, and a
    // reconnect on every selector change. Unfiltered costs some extra events the query
    // cache already de-duplicates by key, and is correct for every page by construction.
    // Cheap and right beats clever and conditional.
    //
    // This also removes SSE's dependency on ProjectContext entirely — one fewer consumer
    // of the ambient value we intend to delete.
    const handle: SseHandle = startSse({
      token,
      queryClient,
      onConnect: () => setIsConnected(true),
      onDisconnect: () => setIsConnected(false),
      onError: () => setIsConnected(false)
    });

    if (handle.unsupported) {
      setIsSupported(false);
      logger.warn('SSE not supported, falling back to polling');
      // TODO: Enable React Query polling as fallback
    }

    return () => {
      handle.stop?.();
    };
  }, [token, queryClient]);

  return (
    <SseContext.Provider value={{ isConnected, isSupported, evidence }}>
      {children}
    </SseContext.Provider>
  );
};
