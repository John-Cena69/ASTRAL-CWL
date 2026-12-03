import { useEffect, useState } from 'react';
import { Check, Pause, RefreshCw, WifiOff } from 'lucide-react';
import type { LiveRefreshState } from '@/hooks/useLiveRefresh';
import { subscribeActiveLiveStatus, type ActiveLiveStatus } from '@/lib/liveSync';

function formatRelativeAgo(ts: number | null, now: number): string {
  if (!ts) return 'Syncing...';
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

interface LiveRefreshButtonProps {
  live: LiveRefreshState;
  label?: string;
  compact?: boolean;
  className?: string;
  disabled?: boolean;
}

/**
 * Page-level quiet refresh button with an integrated live status dot.
 * Clicking refreshes data in-place without unmounting tables or resetting scroll position.
 */
export function LiveRefreshButton({
  live,
  label = 'Refresh',
  compact = false,
  className = '',
  disabled = false,
}: LiveRefreshButtonProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(id);
  }, []);

  const { isRefreshing, justUpdated, isOnline, paused, pauseReason, lastUpdatedAt, manualRefresh } = live;
  const ago = formatRelativeAgo(lastUpdatedAt, now);

  const tooltip = !isOnline
    ? 'Browser is offline — live updates will resume automatically when reconnected'
    : paused
      ? `${pauseReason || 'Auto-refresh paused while editing'} · Click to refresh now`
      : `Live auto-sync active (checked ${ago}) · Click to refresh without losing scroll position`;

  return (
    <button
      type="button"
      onClick={() => void manualRefresh()}
      disabled={disabled || isRefreshing}
      title={tooltip}
      className={`astral-btn-ghost relative select-none ${compact ? 'text-xs py-2 px-3' : ''} ${
        justUpdated
          ? 'border-emerald-400/45 text-emerald-200 bg-emerald-500/10'
          : ''
      } ${className}`}
    >
      <span className="relative flex items-center justify-center">
        {!isOnline ? (
          <WifiOff className="w-3.5 h-3.5 text-rose-300" />
        ) : justUpdated && !isRefreshing ? (
          <Check className="w-3.5 h-3.5 text-emerald-300" />
        ) : (
          <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin text-gold-300' : ''}`} />
        )}
      </span>

      <span>{isRefreshing ? 'Refreshing...' : justUpdated ? 'Updated' : label}</span>

      {/* Subtle live status dot */}
      <span
        aria-hidden="true"
        className={`ml-0.5 h-2 w-2 rounded-full transition-all duration-300 ${
          !isOnline
            ? 'bg-rose-400'
            : paused
              ? 'bg-amber-400'
              : justUpdated
                ? 'bg-emerald-300 shadow-[0_0_8px_rgba(110,231,183,0.95)] scale-110'
                : 'bg-emerald-400/90 shadow-[0_0_6px_rgba(52,211,153,0.65)]'
        }`}
      />
    </button>
  );
}

/**
 * Sticky-header live status pill — always visible even when scrolled deep down a roster/table.
 * Shows live sync state at a glance and lets the user trigger an instant quiet refresh from anywhere on the page.
 */
export function HeaderLiveIndicator() {
  const [status, setStatus] = useState<ActiveLiveStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    return subscribeActiveLiveStatus((next) => setStatus({ ...next }));
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(id);
  }, []);

  if (!status || !status.active) return null;

  const { paused, pauseReason, isRefreshing, isAutoSyncing, justUpdated, isOnline, lastUpdatedAt, triggerRefresh } =
    status;
  const ago = formatRelativeAgo(lastUpdatedAt, now);

  const pillClasses = !isOnline
    ? 'border-rose-500/35 bg-rose-500/10 text-rose-200'
    : paused
      ? 'border-amber-400/35 bg-amber-500/10 text-amber-200'
      : justUpdated
        ? 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200 shadow-sm shadow-emerald-500/10'
        : 'border-astral-700/35 bg-space-800/70 text-astral-200 hover:border-astral-500/50 hover:text-white';

  const title = !isOnline
    ? 'Offline — waiting for connection to resume live updates'
    : paused
      ? pauseReason || 'Live updates paused while editing so your changes stay safe'
      : `Live data active · Last synced ${ago}${triggerRefresh ? ' · Click to refresh quietly' : ''}`;

  return (
    <button
      type="button"
      onClick={() => {
        if (!paused && triggerRefresh && !isRefreshing) triggerRefresh();
      }}
      disabled={isRefreshing || !triggerRefresh}
      title={title}
      aria-live="polite"
      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-all duration-300 ${pillClasses}`}
    >
      {!isOnline ? (
        <>
          <WifiOff className="w-3.5 h-3.5 text-rose-300 shrink-0" />
          <span className="hidden sm:inline">Offline</span>
        </>
      ) : paused ? (
        <>
          <Pause className="w-3 h-3 text-amber-300 shrink-0" />
          <span className="hidden sm:inline">Editing</span>
          <span className="hidden md:inline text-amber-300/70 text-[11px]">· Auto-sync paused</span>
        </>
      ) : (
        <>
          <span className="relative flex h-2 w-2 shrink-0">
            {(justUpdated || isAutoSyncing) && (
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
            )}
            <span
              className={`relative inline-flex rounded-full h-2 w-2 ${
                justUpdated
                  ? 'bg-emerald-300 shadow-[0_0_8px_rgba(110,231,183,0.95)]'
                  : 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.7)]'
              }`}
            />
          </span>
          <span className="font-medium">
            {isRefreshing ? 'Syncing...' : justUpdated ? 'Updated' : 'Live'}
          </span>
          {lastUpdatedAt && !justUpdated && !isRefreshing && (
            <span className="hidden md:inline text-[11px] text-astral-300/55 tabular-nums">
              · {ago}
            </span>
          )}
          <RefreshCw
            className={`w-3 h-3 opacity-60 shrink-0 transition-transform ${
              isRefreshing || isAutoSyncing ? 'animate-spin opacity-100 text-gold-300' : ''
            }`}
          />
        </>
      )}
    </button>
  );
}
