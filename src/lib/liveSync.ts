import type { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '@/supabaseClient';

type TableListener = (changedTables: ReadonlySet<string>) => void;

const CHANNEL_NAME = 'astral-live-sync-v1';
const BROADCAST_EVENT = 'tables_changed';

interface SubscriptionEntry {
  tables: Set<string>;
  callback: TableListener;
}

const listeners = new Set<SubscriptionEntry>();
let realtimeChannel: RealtimeChannel | null = null;
let broadcastChannel: BroadcastChannel | null = null;
let initialized = false;

// Coalesce bursts of row-level events (e.g. batch upserts) into a single notification
const pendingTables = new Set<string>();
let flushTimer: number | null = null;

function scheduleFlush(tableOrTables: string | string[]) {
  if (typeof tableOrTables === 'string') {
    if (tableOrTables) pendingTables.add(tableOrTables);
  } else {
    for (const t of tableOrTables) {
      if (t) pendingTables.add(t);
    }
  }
  if (pendingTables.size === 0) return;

  if (flushTimer !== null) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    const snapshot = new Set(pendingTables);
    pendingTables.clear();
    for (const sub of listeners) {
      if (sub.tables.has('*')) {
        sub.callback(snapshot);
        continue;
      }
      for (const table of snapshot) {
        if (sub.tables.has(table)) {
          sub.callback(snapshot);
          break;
        }
      }
    }
  }, 300);
}

function ensureInitialized() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  // 1. Same-browser cross-tab BroadcastChannel (zero latency across open tabs)
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel = new BroadcastChannel(CHANNEL_NAME);
      broadcastChannel.onmessage = (event: MessageEvent<{ tables?: unknown }>) => {
        const raw = event.data?.tables;
        if (Array.isArray(raw)) {
          scheduleFlush(raw.filter((x): x is string => typeof x === 'string'));
        }
      };
    } catch {
      broadcastChannel = null;
    }
  }

  // 2. Supabase Realtime: both Postgres WAL changes AND cross-user broadcast events
  if (supabase) {
    try {
      realtimeChannel = supabase
        .channel(CHANNEL_NAME, {
          config: { broadcast: { self: false } },
        })
        .on(
          'postgres_changes',
          { event: '*', schema: 'public' },
          (payload) => {
            if (payload && typeof payload.table === 'string') {
              scheduleFlush(payload.table);
            }
          }
        )
        .on('broadcast', { event: BROADCAST_EVENT }, (payload) => {
          const raw = (payload?.payload as { tables?: unknown } | undefined)?.tables;
          if (Array.isArray(raw)) {
            scheduleFlush(raw.filter((x): x is string => typeof x === 'string'));
          }
        })
        .subscribe();
    } catch {
      realtimeChannel = null;
    }
  }
}

/**
 * Subscribe to live updates for one or more logical table/topic names.
 * Returns an unsubscribe function.
 */
export function subscribeLiveTables(tables: readonly string[], callback: TableListener): () => void {
  ensureInitialized();
  const entry: SubscriptionEntry = {
    tables: new Set(tables),
    callback,
  };
  listeners.add(entry);
  return () => {
    listeners.delete(entry);
  };
}

/**
 * Broadcast to other tabs and connected users (plus other mounted components in this tab,
 * such as Sidebar or App) that specific tables have mutated.
 */
export function notifyTablesChanged(tables: readonly string[], includeSelf = true): void {
  if (tables.length === 0 || typeof window === 'undefined') return;
  ensureInitialized();

  const list = [...new Set(tables.filter(Boolean))];
  if (includeSelf) {
    scheduleFlush(list);
  }

  if (broadcastChannel) {
    try {
      broadcastChannel.postMessage({ tables: list });
    } catch {
      // ignore
    }
  }

  if (realtimeChannel) {
    void realtimeChannel
      .send({
        type: 'broadcast',
        event: BROADCAST_EVENT,
        payload: { tables: list },
      })
      .catch(() => {
        // ignore if channel is still connecting
      });
  }
}

/* ─── Global Active-Page Live State (drives the sticky top header indicator) ─── */

export interface ActiveLiveStatus {
  active: boolean;
  paused: boolean;
  pauseReason?: string;
  isRefreshing: boolean;
  isAutoSyncing: boolean;
  justUpdated: boolean;
  isOnline: boolean;
  lastUpdatedAt: number | null;
  triggerRefresh: (() => void) | null;
}

const defaultStatus: ActiveLiveStatus = {
  active: false,
  paused: false,
  isRefreshing: false,
  isAutoSyncing: false,
  justUpdated: false,
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  lastUpdatedAt: null,
  triggerRefresh: null,
};

let currentPageStatus: ActiveLiveStatus = defaultStatus;
let currentOwnerId: symbol | null = null;
const statusSubscribers = new Set<(status: ActiveLiveStatus) => void>();

function emitStatus() {
  for (const fn of statusSubscribers) {
    fn(currentPageStatus);
  }
}

export function publishActiveLiveStatus(owner: symbol, status: ActiveLiveStatus): void {
  currentOwnerId = owner;
  currentPageStatus = status;
  emitStatus();
}

export function clearActiveLiveStatus(owner: symbol): void {
  if (currentOwnerId === owner) {
    currentOwnerId = null;
    currentPageStatus = { ...defaultStatus, isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true };
    emitStatus();
  }
}

export function subscribeActiveLiveStatus(fn: (status: ActiveLiveStatus) => void): () => void {
  statusSubscribers.add(fn);
  fn(currentPageStatus);
  return () => {
    statusSubscribers.delete(fn);
  };
}
