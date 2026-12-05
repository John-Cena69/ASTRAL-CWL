import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlignJustify,
  AtSign,
  Check,
  Copy,
  List,
  LoaderCircle,
  Pencil,
  Plus,
  Save,
  Shield,
  Star,
  Trash2,
  UserX,
  WrapText,
  X,
  UserPlus,
} from 'lucide-react';
import { supabase } from '@/supabaseClient';
import type { ClanRosterPlayer } from '@/types';
import StrikePlayerPicker from '@/components/StrikePlayerPicker';
import { commitIfChanged, useLiveRefresh } from '@/hooks/useLiveRefresh';
import { LiveRefreshButton } from '@/components/LiveRefreshButton';
import { notifyTablesChanged } from '@/lib/liveSync';

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function formatDateInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toISOString().split('T')[0];
}

function valueColor(value: number): string {
  if (value <= 0) return 'text-amber-300';
  if (value < 1.5) return 'text-emerald-300';
  if (value < 2.5) return 'text-amber-400';
  return 'text-rose-300';
}

interface StrikeReason {
  id: string;
  value: number;
  reason_text: string;
  is_active: boolean;
  created_at: string | null;
}

interface ClanOverride {
  id: string;
  clan_tag: string;
  global_reason_id: string | null;
  is_enabled: boolean;
  custom_reason_text: string | null;
  custom_value: number | null;
  created_at: string | null;
}

interface ClanCustom {
  id: string;
  clan_tag: string;
  value: number;
  reason_text: string;
  is_active: boolean;
  created_at: string | null;
}

interface PendingStrike {
  id: string | null;
  player_tag: string;
  player_name: string;
  discord_id: string | null;
  value: number;
  reason: string;
  note: string;
  issued_date: string;
}

interface StrikeMentionPrefs {
  layout: 'per_line' | 'single_line';
  usePointer: boolean;
  includeName: boolean;
  includeStrikeDetails: boolean;
  dedupeDiscordIds: boolean;
}

const STRIKE_MENTION_PREFS_KEY = 'astral.strikeMentions.formatPrefs.v1';
const DISCORD_SAFE_CHAR_LIMIT = 1950;

const DEFAULT_STRIKE_MENTION_PREFS: StrikeMentionPrefs = {
  layout: 'per_line',
  usePointer: true,
  includeName: true,
  includeStrikeDetails: false,
  dedupeDiscordIds: true,
};

function loadStrikeMentionPrefs(): StrikeMentionPrefs {
  try {
    const raw = localStorage.getItem(STRIKE_MENTION_PREFS_KEY);
    if (!raw) return DEFAULT_STRIKE_MENTION_PREFS;
    const parsed = JSON.parse(raw) as Partial<StrikeMentionPrefs>;
    return {
      layout: parsed.layout === 'single_line' ? 'single_line' : 'per_line',
      usePointer: parsed.usePointer !== false,
      includeName: parsed.includeName !== false,
      includeStrikeDetails: Boolean(parsed.includeStrikeDetails),
      dedupeDiscordIds: parsed.dedupeDiscordIds !== false,
    };
  } catch {
    return DEFAULT_STRIKE_MENTION_PREFS;
  }
}

function cleanDiscordId(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/^<@!?/, '').replace(/>$/, '').trim();
}

function splitDiscordSafeChunks(text: string, maxLen = DISCORD_SAFE_CHAR_LIMIT): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLen) return [trimmed];

  const delimiter = trimmed.includes('\n') ? '\n' : ' ';
  const parts = trimmed.split(delimiter);
  const chunks: string[] = [];
  let current = '';

  for (const part of parts) {
    if (!part) continue;
    const candidate = current ? `${current}${delimiter}${part}` : part;
    if (candidate.length <= maxLen) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = part.slice(0, maxLen);
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

interface ConfirmedMentionsModalProps {
  strikes: PendingStrike[];
  onClose: () => void;
}

function ConfirmedStrikeMentionsModal({ strikes, onClose }: ConfirmedMentionsModalProps) {
  const [prefs, setPrefs] = useState<StrikeMentionPrefs>(loadStrikeMentionPrefs);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    const { body, documentElement } = document;
    const prevOverflow = body.style.overflow;
    const prevPadding = body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - documentElement.clientWidth;
    body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) body.style.paddingRight = `${scrollbarWidth}px`;
    return () => {
      document.removeEventListener('keydown', onKey);
      body.style.overflow = prevOverflow;
      body.style.paddingRight = prevPadding;
    };
  }, []);

  const updatePrefs = (patch: Partial<StrikeMentionPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(STRIKE_MENTION_PREFS_KEY, JSON.stringify(next));
      } catch {
        // ignore storage failure
      }
      return next;
    });
  };

  // Deduplicate identical player_tag rows while keeping all strikes received by that player
  const byPlayerTag = useMemo(() => {
    const map = new Map<
      string,
      {
        player_tag: string;
        player_name: string;
        discord_id: string;
        strikes: PendingStrike[];
      }
    >();
    for (const s of strikes) {
      const key = s.player_tag.trim().toUpperCase();
      const id = cleanDiscordId(s.discord_id);
      const existing = map.get(key);
      if (existing) {
        existing.strikes.push(s);
        if (!existing.discord_id && id) existing.discord_id = id;
      } else {
        map.set(key, {
          player_tag: s.player_tag,
          player_name: s.player_name,
          discord_id: id,
          strikes: [s],
        });
      }
    }
    return [...map.values()];
  }, [strikes]);

  const linkedPlayers = useMemo(
    () => byPlayerTag.filter((p) => Boolean(p.discord_id)),
    [byPlayerTag]
  );

  const unlinkedPlayers = useMemo(
    () => byPlayerTag.filter((p) => !p.discord_id),
    [byPlayerTag]
  );

  const formattedOutput = useMemo(() => {
    if (linkedPlayers.length === 0) return '';
    const { layout, usePointer, includeName, includeStrikeDetails, dedupeDiscordIds } = prefs;
    const prefix = layout === 'per_line' && usePointer ? '- ' : '';

    const formatStrikeDetail = (items: PendingStrike[]): string => {
      return items
        .map((st) => {
          const v = st.value === 0 ? 'Warning' : st.value > 0 ? `+${st.value}` : `${st.value}`;
          return st.reason ? `${v}: ${st.reason}` : v;
        })
        .join(', ');
    };

    const lines: string[] = [];
    if (dedupeDiscordIds) {
      const byDiscord = new Map<string, typeof linkedPlayers>();
      for (const p of linkedPlayers) {
        const list = byDiscord.get(p.discord_id);
        if (list) list.push(p);
        else byDiscord.set(p.discord_id, [p]);
      }

      for (const [discordId, accounts] of byDiscord.entries()) {
        const parts = [`${prefix}<@${discordId}>`];
        if (includeName) {
          parts.push(accounts.map((a) => `[${a.player_name}]`).join(' '));
        }
        if (includeStrikeDetails) {
          const allStrikes = accounts.flatMap((a) => a.strikes);
          parts.push(`(${formatStrikeDetail(allStrikes)})`);
        }
        lines.push(parts.join(' '));
      }
    } else {
      for (const account of linkedPlayers) {
        const parts = [`${prefix}<@${account.discord_id}>`];
        if (includeName) {
          parts.push(`[${account.player_name}]`);
        }
        if (includeStrikeDetails) {
          parts.push(`(${formatStrikeDetail(account.strikes)})`);
        }
        lines.push(parts.join(' '));
      }
    }

    return lines.join(layout === 'per_line' ? '\n' : ' ');
  }, [linkedPlayers, prefs]);

  const chunks = useMemo(() => splitDiscordSafeChunks(formattedOutput), [formattedOutput]);

  const uniqueDiscordCount = useMemo(() => {
    const ids = new Set(linkedPlayers.map((p) => p.discord_id));
    return ids.size;
  }, [linkedPlayers]);

  const mentionCount = prefs.dedupeDiscordIds ? uniqueDiscordCount : linkedPlayers.length;

  const copyText = async (text: string, key: string) => {
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Copy confirmed strike mentions"
    >
      <div
        className="absolute inset-0 bg-space-950/75 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />

      <div className="relative flex flex-col w-full max-w-lg max-h-[90vh] bg-space-800 border border-gold-400/35 rounded-2xl shadow-2xl shadow-space-950 overflow-hidden">
        {/* Modal Header */}
        <div className="flex items-center justify-between gap-3 px-5 pt-5 pb-4 border-b border-astral-700/30 bg-gradient-to-r from-emerald-500/10 via-space-800 to-space-800">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-400/35 flex items-center justify-center shrink-0">
              <AtSign className="w-5 h-5 text-emerald-300" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display text-lg font-bold text-white truncate">
                Strikes Confirmed — Copy Mentions
              </h3>
              <p className="text-xs text-astral-300/70">
                {strikes.length} strike{strikes.length === 1 ? '' : 's'} across {byPlayerTag.length} player
                {byPlayerTag.length === 1 ? '' : 's'} · {mentionCount} Discord mention
                {mentionCount === 1 ? '' : 's'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-astral-300/70 hover:text-white hover:bg-white/5 rounded-lg transition"
            aria-label="Close popup"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto overscroll-contain p-5 space-y-4">
          {/* 1. Line Style */}
          <div className="space-y-1.5">
            <span className="block text-[11px] font-semibold uppercase tracking-wider text-astral-300/60">
              Line Style
            </span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => updatePrefs({ layout: 'per_line' })}
                className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-left transition ${
                  prefs.layout === 'per_line'
                    ? 'border-gold-400/55 bg-gold-500/15 text-white'
                    : 'border-astral-700/40 bg-space-900/60 text-astral-200 hover:text-white'
                }`}
              >
                <AlignJustify className="w-4 h-4 text-gold-300 shrink-0" />
                <div>
                  <span className="block text-xs font-semibold">Unique Line</span>
                  <span className="block text-[11px] text-astral-300/60">One mention per line</span>
                </div>
              </button>

              <button
                type="button"
                onClick={() => updatePrefs({ layout: 'single_line' })}
                className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-left transition ${
                  prefs.layout === 'single_line'
                    ? 'border-gold-400/55 bg-gold-500/15 text-white'
                    : 'border-astral-700/40 bg-space-900/60 text-astral-200 hover:text-white'
                }`}
              >
                <WrapText className="w-4 h-4 text-gold-300 shrink-0" />
                <div>
                  <span className="block text-xs font-semibold">Single Line</span>
                  <span className="block text-[11px] text-astral-300/60">Space-separated</span>
                </div>
              </button>
            </div>
          </div>

          {/* 2. Format Options */}
          <div className="space-y-1.5">
            <span className="block text-[11px] font-semibold uppercase tracking-wider text-astral-300/60">
              Format Options
            </span>

            <div className="grid sm:grid-cols-2 gap-2">
              <label
                className={`flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 cursor-pointer select-none transition ${
                  prefs.layout === 'per_line' && prefs.usePointer
                    ? 'border-gold-400/45 bg-gold-500/10'
                    : 'border-astral-700/35 bg-space-900/50 hover:border-astral-600/50'
                }`}
              >
                <div className="min-w-0">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-white">
                    <List className="w-3.5 h-3.5 text-gold-300 shrink-0" />
                    Pointer (<span className="font-mono text-gold-300">-</span>)
                  </span>
                  <span className="block font-mono text-[11px] text-astral-300/60 mt-0.5 truncate">
                    - &lt;@ID&gt;
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.layout === 'per_line' && prefs.usePointer}
                  onChange={(e) => {
                    if (e.target.checked) {
                      updatePrefs({ layout: 'per_line', usePointer: true });
                    } else {
                      updatePrefs({ usePointer: false });
                    }
                  }}
                  className="h-4 w-4 rounded accent-gold-400 shrink-0"
                />
              </label>

              <label
                className={`flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 cursor-pointer select-none transition ${
                  prefs.includeName
                    ? 'border-gold-400/45 bg-gold-500/10'
                    : 'border-astral-700/35 bg-space-900/50 hover:border-astral-600/50'
                }`}
              >
                <div className="min-w-0">
                  <span className="block text-xs font-medium text-white">
                    Player Name <span className="font-mono text-gold-300">[name]</span>
                  </span>
                  <span className="block font-mono text-[11px] text-astral-300/60 mt-0.5 truncate">
                    &lt;@ID&gt; [name]
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.includeName}
                  onChange={(e) => updatePrefs({ includeName: e.target.checked })}
                  className="h-4 w-4 rounded accent-gold-400 shrink-0"
                />
              </label>

              <label
                className={`flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 cursor-pointer select-none transition ${
                  prefs.includeStrikeDetails
                    ? 'border-gold-400/45 bg-gold-500/10'
                    : 'border-astral-700/35 bg-space-900/50 hover:border-astral-600/50'
                }`}
              >
                <div className="min-w-0">
                  <span className="block text-xs font-medium text-white">Strike Reason</span>
                  <span className="block font-mono text-[11px] text-astral-300/60 mt-0.5 truncate">
                    (+1: Reason)
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.includeStrikeDetails}
                  onChange={(e) => updatePrefs({ includeStrikeDetails: e.target.checked })}
                  className="h-4 w-4 rounded accent-gold-400 shrink-0"
                />
              </label>

              <label
                className={`flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 cursor-pointer select-none transition ${
                  prefs.dedupeDiscordIds
                    ? 'border-astral-500/40 bg-astral-500/10'
                    : 'border-astral-700/35 bg-space-900/50 hover:border-astral-600/50'
                }`}
              >
                <div className="min-w-0">
                  <span className="block text-xs font-medium text-white">Merge Duplicate IDs</span>
                  <span className="block text-[11px] text-astral-300/60 mt-0.5 truncate">
                    Group multi-accounts
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.dedupeDiscordIds}
                  onChange={(e) => updatePrefs({ dedupeDiscordIds: e.target.checked })}
                  className="h-4 w-4 rounded accent-gold-400 shrink-0"
                />
              </label>
            </div>
          </div>

          {/* 3. Live Preview */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-astral-300/60">
              <span className="font-semibold uppercase tracking-wider">Preview</span>
              <span className="font-mono tabular-nums">
                {formattedOutput.length.toLocaleString()} / 2,000 chars
              </span>
            </div>
            <pre className="min-h-[5.5rem] max-h-52 overflow-y-auto rounded-xl bg-space-950/90 border border-astral-700/40 p-3.5 font-mono text-xs text-astral-100 whitespace-pre-wrap break-all leading-relaxed">
              {formattedOutput || 'None of the confirmed players have a linked Discord ID.'}
            </pre>
          </div>

          {unlinkedPlayers.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2.5">
              <UserX className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <span className="font-semibold">
                  {unlinkedPlayers.length} player{unlinkedPlayers.length === 1 ? ' has' : 's have'} no linked Discord ID:
                </span>{' '}
                <span className="text-amber-200/80">
                  {unlinkedPlayers.map((p) => `[${p.player_name}]`).join(', ')}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="px-5 py-4 border-t border-astral-700/30 bg-space-900/50 flex flex-wrap items-center justify-end gap-2.5">
          <button type="button" onClick={onClose} className="astral-btn-ghost text-xs sm:text-sm">
            Done
          </button>

          {chunks.length <= 1 ? (
            <button
              type="button"
              disabled={!formattedOutput.trim()}
              onClick={() => void copyText(formattedOutput, 'copy-all')}
              className={`astral-btn-primary text-xs sm:text-sm px-5 disabled:opacity-40 disabled:cursor-not-allowed ${
                copiedKey === 'copy-all' ? '!from-emerald-600 !to-emerald-500 shadow-emerald-950/60' : ''
              }`}
            >
              {copiedKey === 'copy-all' ? (
                <>
                  <Check className="w-4 h-4" />
                  <span>Copied Mentions!</span>
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" />
                  <span>
                    {mentionCount > 0
                      ? `Copy ${mentionCount} Mention${mentionCount === 1 ? '' : 's'}`
                      : 'Copy Mentions'}
                  </span>
                </>
              )}
            </button>
          ) : (
            chunks.map((chunk, idx) => {
              const key = `chunk-${idx}`;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => void copyText(chunk, key)}
                  className={`astral-btn-primary text-xs px-4 ${
                    copiedKey === key ? '!from-emerald-600 !to-emerald-500' : ''
                  }`}
                >
                  {copiedKey === key ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Copied {idx + 1}!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>
                        Copy Part {idx + 1}/{chunks.length}
                      </span>
                    </>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

interface StrikeManagerPageProps {
  clanTag: string;
  clanName: string;
  canEdit?: boolean;
}

export default function StrikeManagerPage({ clanTag, clanName, canEdit = true }: StrikeManagerPageProps) {
  const [roster, setRoster] = useState<ClanRosterPlayer[]>([]);
  const [globalReasons, setGlobalReasons] = useState<StrikeReason[]>([]);
  const [overrides, setOverrides] = useState<ClanOverride[]>([]);
  const [customReasons, setCustomReasons] = useState<ClanCustom[]>([]);
  const [pendingStrikes, setPendingStrikes] = useState<PendingStrike[]>([]);
  const [, setLoading] = useState(true);
  const [configLoading, setConfigLoading] = useState(true);
  const [issuing, setIssuing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingClear, setPendingClear] = useState(false);
  const [confirmedMentionsBatch, setConfirmedMentionsBatch] = useState<PendingStrike[] | null>(null);
  const [lastConfirmedBatch, setLastConfirmedBatch] = useState<PendingStrike[] | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editDraft, setEditDraft] = useState<{
    value: string;
    reason: string;
    note: string;
    date: string;
    warning: boolean;
  } | null>(null);

  // Form state for adding a strike to batch
  const [selectedPlayers, setSelectedPlayers] = useState<ClanRosterPlayer[]>([]);
  const [showPicker, setShowPicker] = useState(false);
  const [savingBatch, setSavingBatch] = useState(0);
  const savingRef = useRef(0);
  const [strikeReason, setStrikeReason] = useState('');
  const [strikeValue, setStrikeValue] = useState('');
  const [strikeNote, setStrikeNote] = useState('');
  const [strikeDate, setStrikeDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [isWarning, setIsWarning] = useState(false);
  const [showReasonDropdown, setShowReasonDropdown] = useState(false);

  // Custom override edit state (per-reason pending text/value edits)
  const [customOverrideEdits, setCustomOverrideEdits] = useState<Record<string, { text: string; val: string }>>({});
  const rosterSigRef = useRef<string | null>(null);
  const configSigRef = useRef<string | null>(null);
  const pendingSigRef = useRef<string | null>(null);

  const loadRoster = useCallback(async (silent = false): Promise<boolean> => {
    if (!supabase) {
      if (!silent) setLoading(false);
      return false;
    }
    if (!silent) setLoading(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await fetch(`/api/clan-roster?clan_tag=${encodeURIComponent(clanTag)}`, {
        cache: 'no-store',
        headers,
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        players?: ClanRosterPlayer[];
        error?: string;
      };
      if (body.ok && body.players) {
        return commitIfChanged(rosterSigRef, body.players, setRoster);
      }
      return false;
    } catch {
      return false;
    } finally {
      if (!silent) setLoading(false);
    }
  }, [clanTag]);

  const loadConfig = useCallback(async (silent = false): Promise<boolean> => {
    if (!supabase) {
      if (!silent) setConfigLoading(false);
      return false;
    }
    if (!silent) setConfigLoading(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;

      const [vResp, cResp] = await Promise.all([
        fetch(`/api/strike-config?type=global`, { cache: 'no-store', headers }),
        fetch(`/api/strike-config?type=clan&clan_tag=${encodeURIComponent(clanTag)}`, { cache: 'no-store', headers }),
      ]);
      const vBody = (await vResp.json().catch(() => ({}))) as { ok?: boolean; reasons?: StrikeReason[] };
      const cBody = (await cResp.json().catch(() => ({}))) as { ok?: boolean; overrides?: ClanOverride[]; custom?: ClanCustom[] };
      if (!vBody.ok && !cBody.ok) return false;

      const nextGlobal = vBody.ok ? (vBody.reasons ?? []) : null;
      const nextOverrides = cBody.ok ? (cBody.overrides ?? []) : null;
      const nextCustom = cBody.ok ? (cBody.custom ?? []) : null;

      return commitIfChanged(
        configSigRef,
        { global: nextGlobal, overrides: nextOverrides, custom: nextCustom },
        (payload) => {
          if (payload.global !== null) setGlobalReasons(payload.global);
          if (payload.overrides !== null) {
            const ov = payload.overrides;
            setOverrides(ov);
            setCustomOverrideEdits((prev) => {
              const edits: Record<string, { text: string; val: string }> = silent ? { ...prev } : {};
              ov.forEach((o) => {
                if (o.global_reason_id && (!silent || !edits[o.global_reason_id])) {
                  edits[o.global_reason_id] = {
                    text: o.custom_reason_text ?? '',
                    val: o.custom_value != null ? String(o.custom_value) : '',
                  };
                }
              });
              return edits;
            });
          }
          if (payload.custom !== null) setCustomReasons(payload.custom);
        }
      );
    } catch {
      return false;
    } finally {
      if (!silent) setConfigLoading(false);
    }
  }, [clanTag]);

  const loadPending = useCallback(async (silent = false): Promise<boolean> => {
    if (!supabase) {
      if (!silent) setLoading(false);
      return false;
    }
    if (!silent) setLoading(true);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await fetch(`/api/strikes?action=pending&clan_tag=${encodeURIComponent(clanTag)}`, {
        cache: 'no-store',
        headers,
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        strikes?: any[];
        error?: string;
      };
      if (body.ok && body.strikes) {
        const mapped: PendingStrike[] = body.strikes.map((s) => ({
          id: s.id,
          player_tag: s.player_tag,
          player_name: s.player_name,
          discord_id: s.discord_id,
          value: s.value,
          reason: s.reason,
          note: s.note ?? '',
          issued_date: s.issued_date,
        }));
        return commitIfChanged(pendingSigRef, mapped, setPendingStrikes);
      }
      return false;
    } catch {
      return false;
    } finally {
      if (!silent) setLoading(false);
    }
  }, [clanTag]);

  const refreshAllQuietly = useCallback(async (): Promise<boolean> => {
    const [rChanged, cChanged, pChanged] = await Promise.all([
      loadRoster(true),
      loadConfig(true),
      loadPending(true),
    ]);
    return rChanged || cChanged || pChanged;
  }, [loadRoster, loadConfig, loadPending]);

  const live = useLiveRefresh({
    onRefresh: refreshAllQuietly,
    tables: [
      'strikes_pending',
      'strikes_confirmed',
      'clan_players',
      'strike_reasons_global',
      'clan_strike_overrides',
      'clan_strike_custom',
    ],
    intervalMs: 20_000,
    paused:
      Boolean(editingId) ||
      savingEdit ||
      savingBatch > 0 ||
      confirming ||
      issuing ||
      pendingClear ||
      showPicker ||
      Boolean(confirmedMentionsBatch),
    pauseReason: editingId ? 'Auto-refresh paused while editing pending strike' : 'Strike batch action in progress',
    enabled: Boolean(clanTag),
  });

  useEffect(() => {
    rosterSigRef.current = null;
    configSigRef.current = null;
    pendingSigRef.current = null;
    setConfirmedMentionsBatch(null);
    setLastConfirmedBatch(null);
    void Promise.all([loadRoster(false), loadConfig(false), loadPending(false)]).then(() => {
      live.markUpdated(false);
    });
  }, [clanTag, loadRoster, loadConfig, loadPending]);

  // Build available reasons for this clan: global reasons (respecting overrides) + custom
  const availableReasons = useMemo(() => {
    const reasonMap = new Map<string, { value: number; text: string; enabled: boolean; source: 'global' | 'custom' }>();

    // Add global reasons with overrides applied
    for (const reason of globalReasons) {
      const override = overrides.find((o) => o.global_reason_id === reason.id);
      const enabled = override ? override.is_enabled : true;
      const text = override?.custom_reason_text ?? reason.reason_text;
      const val = override?.custom_value ?? reason.value;
      reasonMap.set(reason.id, { value: val, text, enabled, source: 'global' });
    }

    // Add custom clan reasons
    for (const c of customReasons) {
      if (c.is_active) {
        reasonMap.set(c.id, { value: c.value, text: c.reason_text, enabled: true, source: 'custom' });
      }
    }

    return Array.from(reasonMap.values()).filter((r) => r.enabled);
  }, [globalReasons, overrides, customReasons]);

  // How many strikes each player already has waiting in the batch (shown in the picker).
  const pendingCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of pendingStrikes) counts.set(s.player_tag, (counts.get(s.player_tag) ?? 0) + 1);
    return counts;
  }, [pendingStrikes]);

  // Filtered reasons based on what's typed in the Reason box
  const filteredReasons = useMemo(() => {
    const q = strikeReason.trim().toLowerCase();
    if (!q) return availableReasons;
    return availableReasons.filter((r) => r.text.toLowerCase().includes(q));
  }, [availableReasons, strikeReason]);

  const handleReasonSelect = (reasonText: string) => {
    const reason = availableReasons.find((r) => r.text === reasonText);
    if (reason) {
      setStrikeValue(reason.value.toString());
    }
    setStrikeReason(reasonText);
  };

  const handleAddToBatch = async () => {
    if (!supabase) return;
    if (selectedPlayers.length === 0) {
      setError('Choose at least one player first.');
      return;
    }
    const val = parseFloat(strikeValue);
    if (!isWarning && (!strikeValue.trim() || isNaN(val))) {
      setError('Enter a valid strike value.');
      return;
    }
    if (!strikeReason.trim()) {
      setError('Enter a strike reason.');
      return;
    }
    if (!strikeDate.trim()) {
      setError('Select an issued date.');
      return;
    }

    const finalValue = isWarning ? 0 : val;
    const newStrikes = selectedPlayers.map((player) => ({
      player_tag: player.player_tag,
      player_name: player.player_name,
      discord_id: player.discord_id ?? null,
      value: finalValue,
      reason: strikeReason.trim(),
      note: strikeNote.trim(),
      issued_date: strikeDate,
    }));

    // Show the rows straight away (id = null marks them as "saving"), then reset the form
    // so the next strike can be prepared while this one saves in the background.
    setPendingStrikes((prev) => [...newStrikes.map((s) => ({ ...s, id: null })), ...prev]);
    setSelectedPlayers([]);
    setStrikeValue('');
    setStrikeReason('');
    setStrikeNote('');
    setIsWarning(false);
    setError(null);
    setNotice(null);
    savingRef.current += 1;
    setSavingBatch(savingRef.current);

    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch('/api/strikes?action=pending', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ clan_tag: clanTag, strikes: newStrikes }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Failed to add strike (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Failed to add strike.');
      setNotice(`Added ${newStrikes.length} strike${newStrikes.length === 1 ? '' : 's'} to the batch.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add strike.');
    } finally {
      savingRef.current -= 1;
      setSavingBatch(savingRef.current);
      // Once every in-flight save has landed, reload so rows get real ids (needed for edit/remove)
      // — or disappear if a save failed.
      if (savingRef.current === 0) {
        await loadPending(true);
        live.markUpdated(true);
        notifyTablesChanged(['strikes_pending', 'audit_log'], false);
      }
    }
  };

  const authHeaders = async (): Promise<Record<string, string>> => {
    const { data: session } = await supabase!.auth.getSession();
    const token = session.session?.access_token;
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  const removeFromBatch = async (index: number) => {
    if (!supabase) return;
    const target = pendingStrikes[index];
    if (!target) return;
    if (target.id) {
      try {
        const response = await fetch('/api/strikes?action=delete_pending', {
          method: 'POST',
          headers: await authHeaders(),
          body: JSON.stringify({ id: target.id }),
        });
        const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!response.ok || !body.ok) throw new Error(body.error || 'Failed to remove pending strike.');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to remove pending strike.');
        return;
      }
    }
    setPendingStrikes((prev) => {
      const next = prev.filter((_, i) => i !== index);
      try {
        pendingSigRef.current = JSON.stringify(next);
      } catch {
        // ignore
      }
      return next;
    });
    live.markUpdated(true);
    notifyTablesChanged(['strikes_pending', 'audit_log'], false);
  };

  const copyMention = async (discordId: string) => {
    try {
      await navigator.clipboard.writeText(`<@${discordId}>`);
      setCopiedId(discordId);
      setTimeout(() => setCopiedId((cur) => (cur === discordId ? null : cur)), 1500);
    } catch {
      setError('Could not copy to clipboard.');
    }
  };

  const startEdit = (s: PendingStrike) => {
    if (!s.id) return;
    setEditingId(s.id);
    setEditDraft({
      value: String(s.value),
      reason: s.reason,
      note: s.note,
      date: formatDateInput(s.issued_date),
      warning: s.value === 0,
    });
  };

  const saveEdit = async () => {
    if (!supabase || !editingId || !editDraft) return;
    const val = editDraft.warning ? 0 : parseFloat(editDraft.value);
    if (isNaN(val)) {
      setError('Enter a valid strike value.');
      return;
    }
    if (!editDraft.reason.trim()) {
      setError('Enter a strike reason.');
      return;
    }
    if (!editDraft.date) {
      setError('Select an issued date.');
      return;
    }
    setSavingEdit(true);
    setError(null);
    try {
      const response = await fetch('/api/strikes?action=edit_pending', {
        method: 'POST',
        headers: await authHeaders(),
        body: JSON.stringify({
          id: editingId,
          value: val,
          reason: editDraft.reason.trim(),
          note: editDraft.note.trim(),
          issued_date: editDraft.date,
        }),
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error || 'Failed to save pending strike.');
      setPendingStrikes((prev) => {
        const next = prev.map((p) =>
          p.id === editingId
            ? { ...p, value: val, reason: editDraft.reason.trim(), note: editDraft.note.trim(), issued_date: editDraft.date }
            : p
        );
        try {
          pendingSigRef.current = JSON.stringify(next);
        } catch {
          // ignore
        }
        return next;
      });
      setEditingId(null);
      setEditDraft(null);
      live.markUpdated(true);
      notifyTablesChanged(['strikes_pending', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save pending strike.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmBatch = async () => {
    if (!supabase) return;
    if (pendingStrikes.length === 0) {
      setError('No strikes to confirm.');
      return;
    }
    setConfirming(true);
    setError(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session?.session?.access_token;
      const authUser = session?.session?.user;
      const profileMetadata = authUser?.user_metadata ?? {};
      const discordIdentity = authUser?.identities?.find((identity: any) => identity.provider === 'discord');
      const discordData = discordIdentity?.identity_data ?? {};
      const removeDiscriminator = (value: unknown) =>
        typeof value === 'string' ? value.replace(/#0$/, '') : '';
      const confirmedBy = removeDiscriminator(
        profileMetadata.user_name || discordData.username || profileMetadata.name || 'Unknown'
      );
      const response = await fetch('/api/strikes?action=confirm_batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          clan_tag: clanTag,
          confirmed_by: confirmedBy,
          strikes: pendingStrikes.map((s) => ({
            player_tag: s.player_tag,
            player_name: s.player_name,
            discord_id: s.discord_id,
            value: s.value,
            reason: s.reason,
            note: s.note,
            issued_date: s.issued_date,
          })),
        }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        discord_by_tag?: Record<string, string>;
      };
      if (!response.ok) throw new Error(body.error || `Failed to confirm strikes (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Failed to confirm strikes.');

      const rosterDiscordByTag = new Map(
        roster
          .filter((r) => Boolean(r.discord_id))
          .map((r) => [`#${r.player_tag.trim().toUpperCase().replace(/^#+/, '')}`, r.discord_id!])
      );
      const serverDiscordMap = body.discord_by_tag ?? {};
      const confirmedSnapshot = pendingStrikes.map((s) => {
        const norm = `#${s.player_tag.trim().toUpperCase().replace(/^#+/, '')}`;
        return {
          ...s,
          discord_id: s.discord_id || serverDiscordMap[norm] || rosterDiscordByTag.get(norm) || null,
        };
      });

      setNotice(`Confirmed ${pendingStrikes.length} strike(s).`);
      setLastConfirmedBatch(confirmedSnapshot);
      setConfirmedMentionsBatch(confirmedSnapshot);
      setPendingStrikes([]);
      pendingSigRef.current = JSON.stringify([]);
      await loadPending(true);
      live.markUpdated(true);
      notifyTablesChanged(['strikes_pending', 'strikes_confirmed', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to confirm strikes.');
    } finally {
      setConfirming(false);
    }
  };

  const handleClearPending = async () => {
    if (!supabase) return;
    setPendingClear(true);
    setError(null);
  };

  const executeClearPending = async () => {
    if (!supabase) return;
    setIssuing(true);
    setError(null);
    setPendingClear(false);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch('/api/strikes?action=clear_pending', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ clan_tag: clanTag }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Failed to clear pending strikes (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Failed to clear pending strikes.');
      setPendingStrikes([]);
      pendingSigRef.current = JSON.stringify([]);
      await loadPending(true);
      live.markUpdated(true);
      notifyTablesChanged(['strikes_pending', 'audit_log'], false);
      setNotice('Pending strikes cleared.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear pending strikes.');
    } finally {
      setIssuing(false);
    }
  };

  const handleSaveConfig = async (action: string, payload: Record<string, unknown>) => {
    if (!supabase) return;
    setIssuing(true);
    setError(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const isClanAction = action.startsWith('clan_');
      const endpoint = isClanAction
        ? `/api/strike-config?type=clan&clan_tag=${encodeURIComponent(clanTag)}`
        : '/api/strike-config?type=global';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ action: isClanAction ? action.replace(/^clan_/, '') : action, clan_tag: clanTag, ...payload }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Save failed (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Save failed.');
      setNotice('Strike config saved.');
      await loadConfig(true);
      live.markUpdated(true);
      notifyTablesChanged(['clan_strike_overrides', 'clan_strike_custom', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setIssuing(false);
    }
  };

  const totalPendingValue = pendingStrikes.reduce((sum, s) => sum + s.value, 0);

  return (
    <main className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 py-6 pb-16 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <Shield className="w-6 h-6 text-gold-400" />
            <h2 className="font-display text-2xl font-bold text-white">{clanName} — Strike Manager</h2>
            <p className="text-xs text-gold-400/80 font-mono">{clanTag}</p>
          </div>
          <p className="mt-1 text-sm text-astral-300/60">
            Issue strikes to clan players. Strikes go to pending first, then confirm in batch.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          <LiveRefreshButton live={live} disabled={Boolean(editingId)} />
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200">
          <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
          <p className="text-sm flex-1">{error}</p>
          <button
            type="button"
            onClick={() => setError(null)}
            className="p-1 rounded-lg opacity-60 hover:opacity-100 hover:bg-white/10 transition shrink-0"
            title="Dismiss"
            aria-label="Dismiss error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {notice && !error && (
        <div className="flex items-center gap-3 p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 flex-wrap">
          <Star className="w-5 h-5 flex-shrink-0" />
          <p className="text-sm flex-1 min-w-[12rem]">{notice}</p>
          {notice.startsWith('Confirmed ') && lastConfirmedBatch && lastConfirmedBatch.length > 0 && (
            <button
              type="button"
              onClick={() => setConfirmedMentionsBatch(lastConfirmedBatch)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/40 bg-emerald-500/15 hover:bg-emerald-500/25 px-3 py-1.5 text-xs font-semibold text-emerald-100 transition shrink-0"
            >
              <AtSign className="w-3.5 h-3.5" />
              Copy Mentions
            </button>
          )}
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="p-1 rounded-lg opacity-60 hover:opacity-100 hover:bg-white/10 transition shrink-0"
            title="Dismiss"
            aria-label="Dismiss notification"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {confirmedMentionsBatch && (
        <ConfirmedStrikeMentionsModal
          strikes={confirmedMentionsBatch}
          onClose={() => setConfirmedMentionsBatch(null)}
        />
      )}

      {/* === Issue Strike Batch Form === */}
      {canEdit && (
      <section className="astral-card overflow-hidden">
        <div className="px-6 py-4 border-b border-astral-700/30 flex items-center justify-between gap-4">
          <div>
            <h3 className="font-semibold text-astral-100">Issue Strike (Add to Batch)</h3>
            <p className="mt-1 text-sm text-astral-300/60">
              Select one or more players, set strike details, then add to batch. Confirm all at once below.
            </p>
          </div>
          {savingBatch > 0 && (
            <span className="inline-flex items-center gap-1.5 text-xs text-astral-300/60 shrink-0" aria-live="polite">
              <LoaderCircle className="w-3.5 h-3.5 animate-spin" /> Saving to batch...
            </span>
          )}
        </div>
        <div className="p-6 space-y-4">
          <div className="flex flex-col gap-2">
            <label className="text-xs text-astral-300/60 uppercase tracking-wide">Players</label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowPicker(true)}
                className="astral-btn-ghost"
              >
                <UserPlus className="w-4 h-4" />
                {selectedPlayers.length === 0 ? 'Choose players...' : `Choose players (${selectedPlayers.length} selected)`}
              </button>
              {selectedPlayers.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedPlayers([])}
                  className="text-xs text-astral-300/60 hover:text-white underline underline-offset-2"
                >
                  Clear all
                </button>
              )}
            </div>
            {selectedPlayers.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {selectedPlayers.map((p) => (
                  <span
                    key={p.player_tag}
                    className="inline-flex items-center gap-1.5 rounded-full border border-gold-400/30 bg-gold-500/10 pl-2.5 pr-1 py-0.5 text-xs text-gold-100"
                  >
                    <span className="font-medium">{p.player_name}</span>
                    <span className="font-mono text-gold-300/70">{p.player_tag}</span>
                    <button
                      type="button"
                      onClick={() => setSelectedPlayers((prev) => prev.filter((item) => item.player_tag !== p.player_tag))}
                      className="p-0.5 rounded-full hover:bg-white/10"
                      title={`Remove ${p.player_name}`}
                      aria-label={`Remove ${p.player_name}`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <label className="text-xs text-astral-300/60 uppercase tracking-wide">Reason</label>
            <div className="relative">
              <input
                type="text"
                value={strikeReason}
                onFocus={() => setShowReasonDropdown(true)}
                onChange={(e) => {
                  setShowReasonDropdown(true);
                  setStrikeReason(e.target.value);
                  // Auto-suggest matching reason value
                  const typed = e.target.value.toLowerCase();
                  const match = availableReasons.find((r) => r.text.toLowerCase().includes(typed));
                  if (match && typed && match.text.toLowerCase().startsWith(typed)) {
                    setStrikeValue(match.value.toString());
                  }
                }}
                onBlur={() => setShowReasonDropdown(false)}
                placeholder="Type or select a strike reason..."
                className="astral-input w-full text-sm"
              />
              {showReasonDropdown && filteredReasons.length > 0 && (
                <div className="absolute left-0 right-0 top-full z-20 mt-1 bg-space-800 border border-astral-700/30 rounded-xl shadow-xl max-h-48 overflow-y-auto">
                  {filteredReasons.map((r) => (
                    <div
                      key={`${r.source}-${r.text}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleReasonSelect(r.text);
                        setShowReasonDropdown(false);
                      }}
                      className="px-4 py-2 text-sm cursor-pointer hover:bg-astral-700/30"
                    >
                      <div className="text-astral-200">{r.text}</div>
                      <div className={`text-xs font-mono ${valueColor(r.value)}`}>{r.value}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="grid sm:grid-cols-2 gap-4">
            <div className="flex flex-col gap-2">
              <label className="text-xs text-astral-300/60 uppercase tracking-wide">Value</label>
              <input
                type="number"
                step="0.5"
                value={strikeValue}
                onChange={(e) => setStrikeValue(e.target.value)}
                placeholder="0.5"
                className="astral-input w-full text-sm"
              />
            </div>
            <div className="flex flex-col gap-2">
              <label className="text-xs text-astral-300/60 uppercase tracking-wide">Date</label>
              <input
                type="date"
                value={strikeDate}
                onChange={(e) => setStrikeDate(e.target.value)}
                className="astral-input w-full text-sm"
              />
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <label className="text-xs text-astral-300/60 uppercase tracking-wide">Note</label>
            <input
              type="text"
              value={strikeNote}
              onChange={(e) => setStrikeNote(e.target.value)}
              placeholder="Optional note"
              className="astral-input w-full text-sm"
            />
          </div>

          <div className="flex items-end gap-2">
            <label className="flex items-center gap-2 text-xs text-astral-300/60 cursor-pointer">
              <input
                type="checkbox"
                checked={isWarning}
                onChange={() => setIsWarning(!isWarning)}
                className="h-4 w-4 accent-gold-400"
              />
              Warning (value = 0)
            </label>
          </div>

          <button
            onClick={() => void handleAddToBatch()}
            disabled={issuing || selectedPlayers.length === 0 || (!isWarning && !strikeValue.trim()) || !strikeReason.trim() || !strikeDate.trim()}
            className="astral-btn-primary w-full sm:w-auto"
          >
            <Plus className="w-4 h-4" />
            {selectedPlayers.length > 1 ? `Add ${selectedPlayers.length} Strikes to Batch` : 'Add to Batch'}
          </button>
        </div>
      </section>
      )}

      {showPicker && (
        <StrikePlayerPicker
          clanName={clanName}
          roster={roster}
          initialSelected={selectedPlayers.map((p) => p.player_tag)}
          pendingCounts={pendingCounts}
          onClose={() => setShowPicker(false)}
          onDone={(players) => {
            setSelectedPlayers(players);
            setShowPicker(false);
          }}
        />
      )}

      {/* === Clear Pending Confirmation Modal === */}
      {pendingClear && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Confirm clear pending strikes">
          <div
            className="absolute inset-0 bg-space-950/70 backdrop-blur-sm"
            onClick={() => setPendingClear(false)}
            aria-hidden="true"
          />
          <div className="relative bg-space-800 border border-astral-700/30 rounded-2xl p-6 w-full max-w-sm text-center shadow-2xl shadow-space-950">
            <div className="mx-auto w-12 h-12 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center">
              <Trash2 className="w-6 h-6 text-rose-300" />
            </div>
            <h3 className="mt-4 font-display text-lg font-bold text-white">Clear all pending strikes?</h3>
            <p className="mt-2 text-sm text-astral-200/70">
              This will delete all {pendingStrikes.length} pending strike(s) from the database. This cannot be undone.
            </p>
            <div className="mt-5 grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setPendingClear(false)}
                className="astral-btn-ghost justify-center"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={executeClearPending}
                disabled={issuing}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/15 px-4 py-2.5 text-sm font-semibold text-rose-200 transition hover:bg-rose-500/25"
              >
                {issuing ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                Clear All
              </button>
            </div>
          </div>
        </div>
      )}

      {/* === Pending Batch === */}
      {pendingStrikes.length > 0 && (
        <section className="astral-card overflow-hidden">
          <div className="px-6 py-4 border-b border-astral-700/30">
            <h3 className="font-semibold text-astral-100">Pending Strikes ({pendingStrikes.length})</h3>
            <p className="mt-1 text-sm text-astral-300/60">
              Total value: <span className={`font-bold ${valueColor(totalPendingValue)}`}>{totalPendingValue}</span>
            </p>
          </div>
          <div className="p-6">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-space-700/40">
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Player</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Value</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Reason</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Note</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Date</th>
                  <th className="px-4 py-3 text-right text-astral-300/60 font-medium w-10">Action</th>
                </tr>
              </thead>
              <tbody>
                {pendingStrikes.map((s, idx) => (
                  <tr
                    key={s.id ?? `${s.player_tag}-${idx}`}
                    className="border-t border-astral-700/15 hover:bg-astral-700/10"
                  >
                    <td className="px-4 py-3">
                      <div className="text-astral-100 font-medium">{s.player_name}</div>
                      <div className="text-xs text-astral-300/50 font-mono">{s.player_tag}</div>
                      {s.discord_id && (
                        <div className="flex items-center gap-1 text-xs text-astral-300/40">
                          <span>{s.discord_id}</span>
                          <button
                            type="button"
                            onClick={() => void copyMention(s.discord_id!)}
                            className="p-1 text-astral-300/60 hover:text-gold-200 hover:bg-white/10 rounded"
                            title={`Copy <@${s.discord_id}>`}
                          >
                            {copiedId === s.discord_id ? (
                              <Check className="w-3 h-3 text-emerald-300" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                        </div>
                      )}
                    </td>
                    {editingId && editingId === s.id && editDraft ? (
                      <>
                        <td className="px-4 py-3">
                          <input
                            type="number"
                            step="0.5"
                            value={editDraft.warning ? '0' : editDraft.value}
                            disabled={editDraft.warning}
                            onChange={(e) => setEditDraft({ ...editDraft, value: e.target.value })}
                            className="astral-input w-20 text-sm"
                          />
                          <label className="mt-1 flex items-center gap-1 text-xs text-astral-300/60 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={editDraft.warning}
                              onChange={(e) => setEditDraft({ ...editDraft, warning: e.target.checked })}
                              className="h-3.5 w-3.5 accent-gold-400"
                            />
                            Warning
                          </label>
                        </td>
                        <td className="px-4 py-3">
                          <input
                            type="text"
                            value={editDraft.reason}
                            onChange={(e) => setEditDraft({ ...editDraft, reason: e.target.value })}
                            className="astral-input w-full text-sm"
                          />
                        </td>
                        <td className="px-4 py-3">
                          <input
                            type="text"
                            value={editDraft.note}
                            onChange={(e) => setEditDraft({ ...editDraft, note: e.target.value })}
                            className="astral-input w-full text-sm"
                          />
                        </td>
                        <td className="px-4 py-3">
                          <input
                            type="date"
                            value={editDraft.date}
                            onChange={(e) => setEditDraft({ ...editDraft, date: e.target.value })}
                            className="astral-input text-sm"
                          />
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={saveEdit}
                            disabled={savingEdit}
                            className="p-1.5 text-emerald-300/80 hover:text-emerald-200 hover:bg-emerald-500/10 rounded"
                            title="Save"
                          >
                            {savingEdit ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(null);
                              setEditDraft(null);
                            }}
                            className="p-1.5 text-astral-300/70 hover:text-astral-100 hover:bg-white/10 rounded"
                            title="Cancel"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </td>
                      </>
                    ) : (
                      <>
                        <td className="px-4 py-3 text-astral-100 font-medium">
                          <span className={`font-mono ${valueColor(s.value)}`}>{s.value}</span>
                          {s.value === 0 && <span className="ml-2 text-xs text-amber-300">Warning</span>}
                        </td>
                        <td className="px-4 py-3 text-astral-200">{s.reason}</td>
                        <td className="px-4 py-3 text-astral-300/60">{s.note || '—'}</td>
                        <td className="px-4 py-3 text-astral-100 font-mono text-xs">{formatDate(s.issued_date)}</td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          {canEdit && (
                            <>
                              <button
                                type="button"
                                onClick={() => startEdit(s)}
                                disabled={!s.id}
                                className="p-1.5 text-gold-300/80 hover:text-gold-200 hover:bg-gold-500/10 rounded"
                                title="Edit"
                              >
                                <Pencil className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => removeFromBatch(idx)}
                                className="p-1.5 text-rose-300/70 hover:text-rose-200 hover:bg-rose-500/10 rounded"
                                title="Remove from batch"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </>
                          )}
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {canEdit && (
          <div className="px-6 py-4 border-t border-astral-700/30 flex justify-end gap-2">
            <button
              onClick={handleClearPending}
              disabled={issuing || pendingClear}
              className="astral-btn-ghost" title="Clear all">
              {issuing ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
              Clear All
            </button>
            <button
              onClick={handleConfirmBatch}
              disabled={confirming}
              className="astral-btn-primary"
            >
              {confirming ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
              {confirming ? 'Confirming...' : 'Confirm Batch'}
            </button>
          </div>
          )}
        </section>
      )}

      {/* === Strike Config (Per-Clan Overrides + Custom) === */}
      {canEdit && (
      <section className="astral-card overflow-hidden">
        <div className="px-6 py-4 border-b border-astral-700/30 flex items-center justify-between">
          <div>
            <h3 className="font-semibold text-astral-100">Per-Clan Strike Config</h3>
            <p className="mt-1 text-sm text-astral-300/60">
              Override global reasons or add clan-specific custom reasons.
            </p>
          </div>
        </div>
        <div className="p-6 space-y-6">
          <div className="space-y-4">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-astral-300/60">Global Reason Overrides</h4>
            {configLoading ? (
              <div className="astral-card p-4 text-center text-astral-300/60">
                <LoaderCircle className="w-5 h-5 animate-spin mx-auto" />
              </div>
            ) : globalReasons.length === 0 ? (
              <p className="text-xs text-astral-300/50">No global reasons configured.</p>
            ) : (
              <div className="space-y-3">
                {globalReasons.map((reason) => {
                  const override = overrides.find((o) => o.global_reason_id === reason.id);
                  const isEnabled = override ? override.is_enabled : true;
                  const edit = customOverrideEdits[reason.id] ?? {
                    text: override?.custom_reason_text ?? '',
                    val: override?.custom_value != null ? String(override.custom_value) : '',
                  };
                  return (
                    <div key={reason.id} className="p-3 bg-space-900/40 rounded-xl border border-astral-700/30">
                      <div className="flex items-center justify-between gap-3 mb-2">
                        <span className="text-astral-200 font-medium">{reason.reason_text}</span>
                        <span className={`text-xs font-mono ${valueColor(reason.value)}`}>{reason.value}</span>
                      </div>
                      <div className="grid sm:grid-cols-3 gap-3">
                        <label className="flex items-center gap-2 text-xs text-astral-300/60 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={isEnabled}
                            onChange={() => void handleSaveConfig('clan_save_override', {
                              id: override?.id ?? '',
                              global_reason_id: reason.id,
                              is_enabled: !isEnabled,
                              custom_reason_text: edit.text || undefined,
                              custom_value: edit.val ? parseFloat(edit.val) : undefined,
                            })}
                            className="h-4 w-4 accent-gold-400"
                          />
                          Enabled
                        </label>
                        <div className="flex flex-col gap-1">
                          <label className="text-xs text-astral-300/60 uppercase tracking-wide">Custom Text</label>
                          <input
                            type="text"
                            value={edit.text}
                            onChange={(e) => {
                              setCustomOverrideEdits((prev) => ({
                                ...prev,
                                [reason.id]: { ...prev[reason.id], text: e.target.value },
                              }));
                            }}
                            placeholder="Custom reason text"
                            className="astral-input w-full text-xs"
                          />
                        </div>
                        <div className="flex flex-col gap-1">
                          <label className="text-xs text-astral-300/60 uppercase tracking-wide">Custom Value</label>
                          <input
                            type="number"
                            step="0.5"
                            value={edit.val}
                            onChange={(e) => {
                              setCustomOverrideEdits((prev) => ({
                                ...prev,
                                [reason.id]: { ...prev[reason.id], val: e.target.value },
                              }));
                            }}
                            placeholder="0.5"
                            className="astral-input w-full text-xs"
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="space-y-4">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-astral-300/60">Clan Custom Reasons</h4>
            {customReasons.length === 0 ? (
              <p className="text-xs text-astral-300/50">No custom reasons yet.</p>
            ) : (
              <div className="space-y-3">
                {customReasons.map((c) => (
                  <div key={c.id} className="p-3 bg-space-900/40 rounded-xl border border-astral-700/30 flex items-center justify-between">
                    <div>
                      <span className="text-astral-200 font-medium">{c.reason_text}</span>
                      <span className={`text-xs font-mono ${valueColor(c.value)} ml-2`}>{c.value}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSaveConfig('clan_delete_custom', { id: c.id })}
                      className="p-1.5 text-rose-300/70 hover:text-rose-200"
                      title="Delete custom reason"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="grid sm:grid-cols-3 gap-3">
              <input
                type="text"
                value={strikeReason}
                onChange={(e) => setStrikeReason(e.target.value)}
                placeholder="New reason text"
                className="astral-input w-full text-sm"
              />
              <input
                type="number"
                step="0.5"
                value={strikeValue}
                onChange={(e) => setStrikeValue(e.target.value)}
                placeholder="Value"
                className="astral-input w-full text-sm"
              />
              <button
                onClick={() => void handleSaveConfig('clan_save_custom', {
                  id: '',
                  value: parseFloat(strikeValue) || 0,
                  reason_text: strikeReason.trim(),
                  is_active: true,
                })}
                disabled={issuing || !strikeReason.trim() || !strikeValue.trim()}
                className="astral-btn-primary"
              >
                {issuing ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      </section>
      )}
    </main>
  );
}