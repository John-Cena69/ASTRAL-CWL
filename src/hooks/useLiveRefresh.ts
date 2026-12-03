import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearActiveLiveStatus,
  publishActiveLiveStatus,
  subscribeLiveTables,
} from '@/lib/liveSync';

export interface UseLiveRefreshOptions {
  /**
   * Quietly fetches fresh data and updates component state IN PLACE (never setting initial loading=true).
   * Return `true` when visible data actually changed, or `false`/`void` if unchanged.
   */
  onRefresh: () => Promise<boolean | void>;
  /** Database table names whose changes should trigger an immediate quiet refresh */
  tables?: readonly string[];
  /** Background polling interval in ms while the browser tab is visible (default: 20_000; 0 disables) */
  intervalMs?: number;
  /** Pause automatic background refreshes (e.g. while user is editing form rows) */
  paused?: boolean;
  /** Human-readable reason shown while paused (e.g. "Paused while editing") */
  pauseReason?: string;
  /** Whether live refresh is active (default: true) */
  enabled?: boolean;
  /** Publish this hook's live status to the sticky top header indicator (default: true; set false for Sidebar/App) */
  publishGlobal?: boolean;
}

export interface LiveRefreshState {
  /** True only when user explicitly clicked Refresh */
  isRefreshing: boolean;
  /** True briefly while a silent background check is in flight */
  isAutoSyncing: boolean;
  /** Pulses true for ~2.4s when fresh data lands */
  justUpdated: boolean;
  /** Browser network status */
  isOnline: boolean;
  /** Epoch ms of last successful load or refresh */
  lastUpdatedAt: number | null;
  /** Whether auto-refresh is currently paused (e.g. editing mode) */
  paused: boolean;
  /** Optional pause reason */
  pauseReason?: string;
  /** Trigger an immediate scroll-safe refresh (e.g. from Refresh button) */
  manualRefresh: () => Promise<void>;
  /** Call after initial mount fetch succeeds to stamp initial lastUpdatedAt */
  markUpdated: (didChange?: boolean) => void;
}

/**
 * Compares `next` against `prevRef.current` via fast JSON serialization and only invokes
 * `setter(next)` when the data actually changed (or on initial load).
 * Returns `true` if `next` differed from the previous snapshot.
 */
export function commitIfChanged<T>(
  prevSignatureRef: React.MutableRefObject<string | null>,
  next: T,
  setter: (value: T) => void
): boolean {
  let nextSig = '';
  try {
    nextSig = JSON.stringify(next);
  } catch {
    setter(next);
    return true;
  }
  const isFirst = prevSignatureRef.current === null;
  if (prevSignatureRef.current === nextSig) {
    return false;
  }
  prevSignatureRef.current = nextSig;
  setter(next);
  return !isFirst;
}

export function useLiveRefresh({
  onRefresh,
  tables = [],
  intervalMs = 20_000,
  paused = false,
  pauseReason,
  enabled = true,
  publishGlobal = true,
}: UseLiveRefreshOptions): LiveRefreshState {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isAutoSyncing, setIsAutoSyncing] = useState(false);
  const [justUpdated, setJustUpdated] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  const ownerRef = useRef<symbol | null>(null);
  if (!ownerRef.current) ownerRef.current = Symbol('live-refresh-owner');

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const inFlightRef = useRef(false);
  const queuedAutoRef = useRef(false);
  const dirtyWhilePausedRef = useRef(false);
  const lastRunAtRef = useRef<number>(0);
  const pulseTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
      }
    };
  }, []);

  const flashUpdated = useCallback(() => {
    if (!mountedRef.current) return;
    setJustUpdated(true);
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setJustUpdated(false);
    }, 2400);
  }, []);

  const markUpdated = useCallback(
    (didChange = false) => {
      const now = Date.now();
      lastRunAtRef.current = now;
      if (mountedRef.current) {
        setLastUpdatedAt(now);
        if (didChange) flashUpdated();
      }
    },
    [flashUpdated]
  );

  const runRefresh = useCallback(
    async (mode: 'manual' | 'auto', fromRealtimeEvent = false) => {
      if (!enabledRef.current && mode === 'auto') return;
      if (mode === 'auto' && pausedRef.current) {
        dirtyWhilePausedRef.current = true;
        return;
      }
      if (inFlightRef.current) {
        if (mode === 'auto') queuedAutoRef.current = true;
        return;
      }

      inFlightRef.current = true;
      lastRunAtRef.current = Date.now();

      if (mountedRef.current) {
        if (mode === 'manual') setIsRefreshing(true);
        else setIsAutoSyncing(true);
      }

      try {
        const changed = await onRefreshRef.current();
        if (mountedRef.current) {
          setLastUpdatedAt(Date.now());
          if (changed === true || (fromRealtimeEvent && changed !== false)) {
            flashUpdated();
          }
        }
      } catch {
        // Silent failure in auto mode so transient network blips never disrupt reading
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setIsRefreshing(false);
          setIsAutoSyncing(false);
        }
        if (queuedAutoRef.current && mountedRef.current && !pausedRef.current && enabledRef.current) {
          queuedAutoRef.current = false;
          void runRefresh('auto', true);
        } else {
          queuedAutoRef.current = false;
        }
      }
    },
    [flashUpdated]
  );

  const manualRefresh = useCallback(async () => {
    await runRefresh('manual', false);
  }, [runRefresh]);

  // If updates arrived while paused (e.g. user was editing), catch up quietly as soon as pause ends
  const prevPausedRef = useRef(paused);
  useEffect(() => {
    if (prevPausedRef.current && !paused && enabled) {
      if (dirtyWhilePausedRef.current) {
        dirtyWhilePausedRef.current = false;
        void runRefresh('auto', false);
      }
    }
    prevPausedRef.current = paused;
  }, [paused, enabled, runRefresh]);

  // Subscribe to Realtime / Cross-tab table notifications
  const tablesKey = tables.join(',');
  useEffect(() => {
    if (!enabled || !tablesKey) return;
    const list = tablesKey.split(',').filter(Boolean);
    if (list.length === 0) return;
    return subscribeLiveTables(list, () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        dirtyWhilePausedRef.current = true;
        return;
      }
      void runRefresh('auto', true);
    });
  }, [enabled, tablesKey, runRefresh]);

  // Visibility-aware background polling + focus / online revalidation
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleOnline = () => {
      setIsOnline(true);
      if (enabledRef.current && !pausedRef.current) {
        void runRefresh('auto', false);
      }
    };
    const handleOffline = () => setIsOnline(false);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState !== 'visible') return;
      if (!enabledRef.current || pausedRef.current) return;
      if (dirtyWhilePausedRef.current || Date.now() - lastRunAtRef.current >= 5_000) {
        dirtyWhilePausedRef.current = false;
        void runRefresh('auto', false);
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    let timer: number | null = null;
    if (enabled && intervalMs > 0) {
      timer = window.setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        if (!enabledRef.current || pausedRef.current) return;
        void runRefresh('auto', false);
      }, intervalMs);
    }

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [enabled, intervalMs, runRefresh]);

  // Publish active page status to the sticky header indicator
  useEffect(() => {
    if (!publishGlobal) return;
    const owner = ownerRef.current!;
    publishActiveLiveStatus(owner, {
      active: enabled,
      paused,
      pauseReason,
      isRefreshing,
      isAutoSyncing,
      justUpdated,
      isOnline,
      lastUpdatedAt,
      triggerRefresh: () => void manualRefresh(),
    });
  }, [
    publishGlobal,
    enabled,
    paused,
    pauseReason,
    isRefreshing,
    isAutoSyncing,
    justUpdated,
    isOnline,
    lastUpdatedAt,
    manualRefresh,
  ]);

  useEffect(() => {
    if (!publishGlobal) return;
    const owner = ownerRef.current!;
    return () => {
      clearActiveLiveStatus(owner);
    };
  }, [publishGlobal]);

  return {
    isRefreshing,
    isAutoSyncing,
    justUpdated,
    isOnline,
    lastUpdatedAt,
    paused,
    pauseReason,
    manualRefresh,
    markUpdated,
  };
}
