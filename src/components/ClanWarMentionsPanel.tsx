import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlignJustify,
  AtSign,
  Check,
  Copy,
  Hash,
  List,
  LoaderCircle,
  RefreshCw,
  Search,
  Shield,
  Sparkles,
  Swords,
  UserX,
  Users,
  WrapText,
  X,
} from 'lucide-react';
import { supabase } from '@/supabaseClient';

export interface WarParticipant {
  roster_position: number;
  player_tag: string;
  player_name: string;
  town_hall: number | null;
  discord_id: string | null;
}

interface WarSideSummary {
  tag: string;
  name: string;
  badge_url: string | null;
}

interface WarMetadata {
  state: 'preparation' | 'inWar' | 'warEnded' | string;
  team_size: number;
  clan: WarSideSummary;
  opponent: WarSideSummary;
}

interface ClanWarRosterResponse {
  ok?: boolean;
  in_war?: boolean;
  fetched_at?: string;
  clan_tag?: string;
  warning?: string | null;
  error?: string;
  war?: WarMetadata;
  participants?: WarParticipant[];
}

type LayoutMode = 'single_line' | 'per_line';
type ViewFilter = 'all' | 'selected' | 'linked' | 'unlinked';

interface FormatPrefs {
  layout: LayoutMode;
  usePointer: boolean;
  includePosition: boolean;
  includePlayerName: boolean;
  dedupeUsers: boolean;
}

const PREFS_STORAGE_KEY = 'astral.warMentions.formatPrefs.v1';
const DISCORD_CHAR_LIMIT = 1950;

const DEFAULT_PREFS: FormatPrefs = {
  layout: 'single_line',
  usePointer: false,
  includePosition: false,
  includePlayerName: false,
  dedupeUsers: true,
};

function loadSavedPrefs(): FormatPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<FormatPrefs>;
    return {
      layout: parsed.layout === 'per_line' ? 'per_line' : 'single_line',
      usePointer: Boolean(parsed.usePointer),
      includePosition: Boolean(parsed.includePosition),
      includePlayerName: Boolean(parsed.includePlayerName),
      dedupeUsers: parsed.dedupeUsers !== false,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function getTownHallImage(level: number | null): string | null {
  if (!level || level < 1) return null;
  const clamped = Math.min(Math.max(Math.round(level), 1), 19);
  return `/${clamped}.png`;
}

function cleanDiscordId(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/^<@!?/, '').replace(/>$/, '').trim();
}

function formatFetchedTime(iso: string | null, nowMs: number): string {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '';
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function parseSlotRangeExpression(input: string, maxSlot: number): number[] {
  const result = new Set<number>();
  const tokens = input
    .replace(/[#[\]]/g, '')
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*[-–:]\s*(\d+)$/);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      const start = Math.max(1, Math.min(a, b));
      const end = Math.min(maxSlot, Math.max(a, b));
      for (let i = start; i <= end; i += 1) result.add(i);
      continue;
    }
    if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (n >= 1 && n <= maxSlot) result.add(n);
    }
  }
  return [...result].sort((a, b) => a - b);
}

function splitIntoDiscordChunks(text: string, maxLen = DISCORD_CHAR_LIMIT): string[] {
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

interface ClanWarMentionsPanelProps {
  clanTag: string;
  clanName: string;
  onWarSummaryChange?: (summary: {
    loaded: boolean;
    inWar: boolean;
    total: number;
    selected: number;
  }) => void;
}

export default function ClanWarMentionsPanel({
  clanTag,
  clanName,
  onWarSummaryChange,
}: ClanWarMentionsPanelProps) {
  const [fetching, setFetching] = useState(false);
  const [hasFetched, setHasFetched] = useState(false);
  const [inWar, setInWar] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [war, setWar] = useState<WarMetadata | null>(null);
  const [participants, setParticipants] = useState<WarParticipant[]>([]);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Selection state (keyed by normalized player_tag)
  const [selectedTags, setSelectedTags] = useState<Set<string>>(() => new Set());
  const lastClickedPositionRef = useRef<number | null>(null);

  // Search, view filter & quick slot range picker
  const [search, setSearch] = useState('');
  const [viewFilter, setViewFilter] = useState<ViewFilter>('all');
  const [slotInput, setSlotInput] = useState('');
  const [slotNotice, setSlotNotice] = useState<string | null>(null);

  // Persisted format options
  const [prefs, setPrefs] = useState<FormatPrefs>(loadSavedPrefs);

  const updatePrefs = (patch: Partial<FormatPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  // Copy feedback + relative time ticker
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 10_000);
    return () => window.clearInterval(id);
  }, []);

  const flashCopied = (key: string) => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((cur) => (cur === key ? null : cur));
    }, 1800);
  };

  const copyToClipboard = async (text: string, key: string) => {
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      flashCopied(key);
    } catch {
      setError('Could not access clipboard. Please check browser permissions.');
    }
  };

  const fetchWarRoster = useCallback(
    async (selectAllOnLoad = false) => {
      if (!supabase || !clanTag.trim() || fetching) return;
      setFetching(true);
      setError(null);
      setSlotNotice(null);

      try {
        const { data: session } = await supabase.auth.getSession();
        const token = session.session?.access_token;
        const response = await fetch(
          `/api/clan-war-roster?clan_tag=${encodeURIComponent(clanTag)}`,
          {
            cache: 'no-store',
            headers: token ? { Authorization: `Bearer ${token}` } : {},
          }
        );
        const body = (await response.json().catch(() => ({}))) as ClanWarRosterResponse;
        if (!response.ok || !body.ok) {
          throw new Error(body.error || `Failed to fetch war roster (HTTP ${response.status}).`);
        }

        setHasFetched(true);
        setFetchedAt(body.fetched_at ?? new Date().toISOString());
        setWarning(body.warning ?? null);

        if (!body.in_war || !body.war) {
          setInWar(false);
          setWar(null);
          setParticipants([]);
          setSelectedTags(new Set());
          return;
        }

        const nextParticipants = body.participants ?? [];
        setInWar(true);
        setWar(body.war);
        setParticipants(nextParticipants);

        setSelectedTags((prev) => {
          if (selectAllOnLoad) {
            return new Set(nextParticipants.map((p) => p.player_tag));
          }
          const validTags = new Set(nextParticipants.map((p) => p.player_tag));
          const kept = new Set<string>();
          for (const t of prev) {
            if (validTags.has(t)) kept.add(t);
          }
          return kept;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to fetch current war.';
        setError(
          msg.includes('Failed to fetch') || msg.includes('Load failed')
            ? `${msg} (Fetching live war data needs the deployed site or "npx vercel dev".)`
            : msg
        );
      } finally {
        setFetching(false);
      }
    },
    [clanTag, fetching]
  );

  useEffect(() => {
    onWarSummaryChange?.({
      loaded: hasFetched,
      inWar,
      total: participants.length,
      selected: selectedTags.size,
    });
  }, [hasFetched, inWar, participants.length, selectedTags.size, onWarSummaryChange]);

  const discordAccountCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of participants) {
      const id = cleanDiscordId(p.discord_id);
      if (id) map.set(id, (map.get(id) ?? 0) + 1);
    }
    return map;
  }, [participants]);

  // Selected participants strictly ordered by war roster position [1] -> [50]
  const selectedParticipants = useMemo(
    () => participants.filter((p) => selectedTags.has(p.player_tag)),
    [participants, selectedTags]
  );

  const selectedLinked = useMemo(
    () => selectedParticipants.filter((p) => Boolean(cleanDiscordId(p.discord_id))),
    [selectedParticipants]
  );

  const selectedUnlinked = useMemo(
    () => selectedParticipants.filter((p) => !cleanDiscordId(p.discord_id)),
    [selectedParticipants]
  );

  const uniqueSelectedDiscordCount = useMemo(() => {
    const ids = new Set<string>();
    for (const p of selectedLinked) ids.add(cleanDiscordId(p.discord_id));
    return ids.size;
  }, [selectedLinked]);

  const counts = useMemo(() => {
    let linked = 0;
    let unlinked = 0;
    for (const p of participants) {
      if (cleanDiscordId(p.discord_id)) linked += 1;
      else unlinked += 1;
    }
    return { linked, unlinked };
  }, [participants]);

  const visibleParticipants = useMemo(() => {
    const q = search.trim().toLowerCase().replace(/^[#[\]]+|[\]]+$/g, '');
    return participants.filter((p) => {
      if (viewFilter === 'selected' && !selectedTags.has(p.player_tag)) return false;
      if (viewFilter === 'linked' && !cleanDiscordId(p.discord_id)) return false;
      if (viewFilter === 'unlinked' && Boolean(cleanDiscordId(p.discord_id))) return false;

      if (!q) return true;
      if (String(p.roster_position) === q) return true;
      return (
        p.player_name.toLowerCase().includes(q) ||
        p.player_tag.toLowerCase().replace(/^#/, '').includes(q) ||
        (p.discord_id ?? '').toLowerCase().includes(q)
      );
    });
  }, [participants, search, viewFilter, selectedTags]);

  const handleRowToggle = (participant: WarParticipant, shiftKey = false) => {
    const pos = participant.roster_position;
    const anchor = lastClickedPositionRef.current;

    if (shiftKey && anchor !== null && anchor !== pos) {
      const low = Math.min(anchor, pos);
      const high = Math.max(anchor, pos);
      const shouldSelect = !selectedTags.has(participant.player_tag);
      setSelectedTags((prev) => {
        const next = new Set(prev);
        for (const p of participants) {
          if (p.roster_position >= low && p.roster_position <= high) {
            if (shouldSelect) next.add(p.player_tag);
            else next.delete(p.player_tag);
          }
        }
        return next;
      });
      lastClickedPositionRef.current = pos;
      return;
    }

    lastClickedPositionRef.current = pos;
    setSelectedTags((prev) => {
      const next = new Set(prev);
      if (next.has(participant.player_tag)) next.delete(participant.player_tag);
      else next.add(participant.player_tag);
      return next;
    });
  };

  const selectAll = () => setSelectedTags(new Set(participants.map((p) => p.player_tag)));
  const clearAll = () => setSelectedTags(new Set());
  const invertSelection = () =>
    setSelectedTags((prev) => {
      const next = new Set<string>();
      for (const p of participants) {
        if (!prev.has(p.player_tag)) next.add(p.player_tag);
      }
      return next;
    });

  const selectByPredicate = (fn: (p: WarParticipant) => boolean) => {
    setSelectedTags(new Set(participants.filter(fn).map((p) => p.player_tag)));
  };

  const applySlotExpression = (mode: 'replace' | 'add') => {
    if (!slotInput.trim() || participants.length === 0) return;
    const positions = parseSlotRangeExpression(slotInput, participants.length);
    if (positions.length === 0) {
      setSlotNotice(`Enter valid war positions between 1 and ${participants.length} (e.g. 1-10, 14, 28).`);
      return;
    }
    const posSet = new Set(positions);
    setSelectedTags((prev) => {
      const next = mode === 'add' ? new Set(prev) : new Set<string>();
      for (const p of participants) {
        if (posSet.has(p.roster_position)) next.add(p.player_tag);
      }
      return next;
    });
    setSlotNotice(
      `${mode === 'add' ? 'Added' : 'Selected'} ${positions.length} war slot${positions.length === 1 ? '' : 's'}.`
    );
    setSlotInput('');
  };

  // Build exact formatted Discord mentions output
  const formattedOutput = useMemo(() => {
    if (selectedLinked.length === 0) return '';

    const { layout, usePointer, includePosition, includePlayerName, dedupeUsers } = prefs;
    const prefix = layout === 'per_line' && usePointer ? '- ' : '';

    const formatSingleEntry = (id: string, entries: WarParticipant[]): string => {
      const mention = `<@${id}>`;
      if (!includePlayerName && !includePosition) {
        return `${prefix}${mention}`;
      }

      if (includePlayerName && includePosition) {
        const suffix = entries.map((e) => `${e.player_name} [${e.roster_position}]`).join(', ');
        return `${prefix}${mention} ${suffix}`;
      }

      if (includePlayerName) {
        const names = [...new Set(entries.map((e) => e.player_name))].join(', ');
        return `${prefix}${mention} ${names}`;
      }

      // includePosition === true && includePlayerName === false
      // In Discord, `<@id> [1]` renders visually as `@DiscordName [1]`
      const positions = entries.map((e) => `[${e.roster_position}]`).join(' ');
      return `${prefix}${mention} ${positions}`;
    };

    const items: string[] = [];
    if (dedupeUsers) {
      const grouped = new Map<string, WarParticipant[]>();
      for (const p of selectedLinked) {
        const id = cleanDiscordId(p.discord_id);
        const bucket = grouped.get(id);
        if (bucket) bucket.push(p);
        else grouped.set(id, [p]);
      }
      for (const [id, entries] of grouped.entries()) {
        items.push(formatSingleEntry(id, entries));
      }
    } else {
      for (const p of selectedLinked) {
        const id = cleanDiscordId(p.discord_id);
        items.push(formatSingleEntry(id, [p]));
      }
    }

    return items.join(layout === 'per_line' ? '\n' : ' ');
  }, [selectedLinked, prefs]);

  const discordChunks = useMemo(
    () => splitIntoDiscordChunks(formattedOutput, DISCORD_CHAR_LIMIT),
    [formattedOutput]
  );

  const mentionCount = prefs.dedupeUsers ? uniqueSelectedDiscordCount : selectedLinked.length;
  const halfPoint = Math.ceil(participants.length / 2);

  const warStateBadge = useMemo(() => {
    if (!war) return null;
    if (war.state === 'preparation') {
      return { label: 'Preparation Day', cls: 'border-amber-400/35 bg-amber-500/15 text-amber-200' };
    }
    if (war.state === 'inWar') {
      return { label: 'Battle Day', cls: 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200' };
    }
    return { label: 'War Ended', cls: 'border-slate-400/35 bg-slate-500/15 text-slate-200' };
  }, [war]);

  const allVisibleSelected =
    visibleParticipants.length > 0 &&
    visibleParticipants.every((p) => selectedTags.has(p.player_tag));

  const toggleAllVisible = () => {
    setSelectedTags((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const p of visibleParticipants) next.delete(p.player_tag);
      } else {
        for (const p of visibleParticipants) next.add(p.player_tag);
      }
      return next;
    });
  };

  /* ─── 1. Initial On-Demand Fetch Card ─── */
  if (!hasFetched) {
    return (
      <section className="astral-card relative overflow-hidden p-8 sm:p-12 text-center shadow-2xl shadow-space-950/70">
        <div className="pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 h-56 w-96 rounded-full bg-gold-400/[0.07] blur-3xl" />

        <div className="relative max-w-lg mx-auto">
          <div className="mx-auto w-16 h-16 rounded-2xl bg-gradient-to-br from-gold-400/20 via-astral-600/25 to-space-800 border border-gold-400/35 flex items-center justify-center shadow-xl shadow-space-950/80">
            <AtSign className="w-8 h-8 text-gold-300" />
          </div>

          <h3 className="mt-5 font-display text-2xl font-bold text-white">
            War Roster Discord Mentions
          </h3>
          <p className="mt-2 text-sm text-astral-200/70 leading-relaxed">
            Fetch <span className="text-white font-semibold">{clanName}</span>&rsquo;s current war participants from the
            Clash of Clans API, ordered <span className="font-mono text-gold-300">[1] – [50]</span> by war roster
            position for quick mass Discord mention copying.
          </p>

          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => void fetchWarRoster(false)}
              disabled={fetching}
              className="astral-btn-primary px-6 py-3 text-sm shadow-xl shadow-astral-950/70"
            >
              {fetching ? (
                <LoaderCircle className="w-4 h-4 animate-spin" />
              ) : (
                <Swords className="w-4 h-4" />
              )}
              {fetching ? 'Fetching War Roster...' : 'Fetch War Roster'}
            </button>

            <button
              type="button"
              onClick={() => void fetchWarRoster(true)}
              disabled={fetching}
              className="astral-btn-ghost px-5 py-3 text-sm border-gold-400/30 text-gold-200 hover:bg-gold-500/10"
              title="Fetch war roster and pre-select all participants"
            >
              <Sparkles className="w-4 h-4 text-gold-300" />
              Fetch &amp; Select All
            </button>
          </div>

          {error && (
            <div className="mt-5 flex items-start gap-3 p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-left">
              <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
              <p className="text-sm flex-1">{error}</p>
              <button
                type="button"
                onClick={() => setError(null)}
                className="p-1 rounded-lg opacity-60 hover:opacity-100 hover:bg-white/10"
                aria-label="Dismiss error"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  /* ─── 2. Not Currently in War State ─── */
  if (!inWar || !war) {
    return (
      <section className="astral-card p-10 text-center space-y-4">
        <div className="mx-auto w-14 h-14 rounded-2xl bg-space-900/80 border border-astral-700/40 flex items-center justify-center">
          <Shield className="w-7 h-7 text-astral-300/50" />
        </div>
        <div>
          <h3 className="font-display text-xl font-bold text-white">{clanName} is not currently in a war</h3>
          <p className="mt-1.5 text-sm text-astral-300/60 max-w-md mx-auto">
            Once a war is matched, click below to load the war roster and copy Discord mentions.
          </p>
        </div>
        <div className="pt-1">
          <button
            type="button"
            onClick={() => void fetchWarRoster(false)}
            disabled={fetching}
            className="astral-btn-primary"
          >
            {fetching ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            {fetching ? 'Checking CoC API...' : 'Check Again'}
          </button>
        </div>
      </section>
    );
  }

  /* ─── 3. Two-Column War Roster Selector + Sticky Format & Copy Studio ─── */
  return (
    <div className="space-y-5 pb-20 lg:pb-8">
      {error && (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200">
          <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
          <p className="text-sm flex-1">{error}</p>
          <button
            type="button"
            onClick={() => setError(null)}
            className="p-1 rounded-lg opacity-60 hover:opacity-100 hover:bg-white/10"
            aria-label="Dismiss error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {warning && (
        <div className="flex items-start gap-3 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <p className="flex-1">{warning}</p>
          <button
            type="button"
            onClick={() => setWarning(null)}
            className="p-0.5 rounded opacity-60 hover:opacity-100"
            aria-label="Dismiss warning"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Compact War Header Bar */}
      <section className="astral-card px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0">
          {war.clan.badge_url ? (
            <img src={war.clan.badge_url} alt="" className="w-11 h-11 object-contain drop-shadow shrink-0" />
          ) : (
            <div className="w-11 h-11 rounded-xl bg-astral-800/50 border border-gold-400/30 flex items-center justify-center shrink-0">
              <Swords className="w-5 h-5 text-gold-300" />
            </div>
          )}

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-display text-base sm:text-lg font-bold text-white truncate">
                {war.clan.name}
              </span>
              <span className="font-display text-xs font-bold text-gold-400">VS</span>
              <span className="font-display text-base sm:text-lg font-bold text-astral-100 truncate">
                {war.opponent.name}
              </span>
              <span className="font-mono text-xs text-astral-300/55">{war.opponent.tag}</span>
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-astral-300/70">
              {warStateBadge && (
                <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${warStateBadge.cls}`}>
                  {warStateBadge.label}
                </span>
              )}
              <span>
                <span className="text-white font-semibold tabular-nums">{participants.length}</span> war participants
              </span>
              <span>·</span>
              <span>
                <span className="text-emerald-300 font-semibold tabular-nums">{counts.linked}</span>/{participants.length}{' '}
                Discord linked
              </span>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void fetchWarRoster(false)}
          disabled={fetching}
          className="astral-btn-ghost text-xs py-2 px-3.5 border-gold-400/30 hover:border-gold-400/60 self-start sm:self-center shrink-0"
          title="Re-fetch current war lineup from the Clash of Clans API"
        >
          <RefreshCw className={`w-4 h-4 ${fetching ? 'animate-spin text-gold-300' : 'text-gold-300'}`} />
          <span>{fetching ? 'Fetching...' : 'Fetch War Roster'}</span>
          {fetchedAt && !fetching && (
            <span className="text-[11px] text-astral-300/55">
              · {formatFetchedTime(fetchedAt, nowMs)}
            </span>
          )}
        </button>
      </section>

      {/* Main Split Workspace: Left = War Roster (#1–#50), Right = Sticky Format & Copy Studio */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* ─── LEFT: 50-Participant War Roster ─── */}
        <section className="lg:col-span-7 xl:col-span-8 astral-card overflow-hidden shadow-2xl shadow-space-950/60">
          {/* Selection Controls */}
          <div className="p-4 border-b border-astral-700/25 bg-space-900/35 space-y-3">
            {/* Quick Select Pills */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-astral-300/55 mr-1">
                Select:
              </span>

              <button
                type="button"
                onClick={selectAll}
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold border transition ${
                  selectedTags.size === participants.length && participants.length > 0
                    ? 'border-gold-400/50 bg-gold-500/20 text-gold-200'
                    : 'border-astral-700/40 bg-space-800/70 text-astral-100 hover:border-gold-400/40 hover:text-white'
                }`}
              >
                All ({participants.length})
              </button>

              {participants.length >= 10 && (
                <>
                  <button
                    type="button"
                    onClick={() => selectByPredicate((p) => p.roster_position <= halfPoint)}
                    className="px-2.5 py-1 rounded-lg text-xs font-medium border border-astral-700/40 bg-space-800/70 text-astral-200 hover:text-white transition"
                  >
                    Top [1–{halfPoint}]
                  </button>
                  <button
                    type="button"
                    onClick={() => selectByPredicate((p) => p.roster_position > halfPoint)}
                    className="px-2.5 py-1 rounded-lg text-xs font-medium border border-astral-700/40 bg-space-800/70 text-astral-200 hover:text-white transition"
                  >
                    Bottom [{halfPoint + 1}–{participants.length}]
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={invertSelection}
                className="px-2.5 py-1 rounded-lg text-xs font-medium border border-astral-700/40 bg-space-800/70 text-astral-200 hover:text-white transition"
              >
                Invert
              </button>

              {selectedTags.size > 0 && (
                <button
                  type="button"
                  onClick={clearAll}
                  className="px-2.5 py-1 rounded-lg text-xs font-medium text-rose-300 hover:text-rose-200 hover:bg-rose-500/10 rounded-lg transition"
                >
                  Clear ({selectedTags.size})
                </button>
              )}
            </div>

            {/* Search + Slot Range Input */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
              <div className="relative sm:col-span-6">
                <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-astral-300/50 pointer-events-none" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search [pos], name, #tag, Discord ID..."
                  className="astral-input w-full pl-9 pr-8 py-1.5 text-xs"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-astral-300/60 hover:text-white rounded"
                    aria-label="Clear search"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  applySlotExpression('add');
                }}
                className="sm:col-span-6 flex items-center gap-1.5"
              >
                <div className="relative flex-1">
                  <Hash className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-gold-400/70 pointer-events-none" />
                  <input
                    type="text"
                    value={slotInput}
                    onChange={(e) => {
                      setSlotInput(e.target.value);
                      if (slotNotice) setSlotNotice(null);
                    }}
                    placeholder={`Positions (e.g. 1-10, 14, ${participants.length})`}
                    className="astral-input w-full pl-7 pr-2.5 py-1.5 text-xs font-mono"
                    aria-label="Select war positions or ranges"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!slotInput.trim()}
                  className="astral-btn-ghost py-1.5 px-2.5 text-xs shrink-0 disabled:opacity-40"
                  title="Add these war positions to selection"
                >
                  + Add
                </button>
                <button
                  type="button"
                  disabled={!slotInput.trim()}
                  onClick={() => applySlotExpression('replace')}
                  className="astral-btn-ghost py-1.5 px-2.5 text-xs shrink-0 border-gold-400/30 text-gold-200 hover:bg-gold-500/10 disabled:opacity-40"
                  title="Select only these war positions"
                >
                  Only
                </button>
              </form>
            </div>

            {slotNotice && <p className="text-xs text-gold-300/90">{slotNotice}</p>}

            {/* Filter Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex flex-wrap rounded-xl bg-space-950/75 p-0.5 border border-astral-700/35 gap-0.5">
                {(
                  [
                    ['all', `All (${participants.length})`],
                    ['selected', `Selected (${selectedTags.size})`],
                    ['linked', `Linked (${counts.linked})`],
                    ...(counts.unlinked > 0 ? ([['unlinked', `Unlinked (${counts.unlinked})`]] as const) : []),
                  ] as readonly [ViewFilter, string][]
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setViewFilter(key)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition ${
                      viewFilter === key
                        ? 'bg-gold-500/20 text-gold-200 border border-gold-400/40'
                        : 'border border-transparent text-astral-300/65 hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <span className="text-[11px] text-astral-300/50 hidden sm:inline">
                Shift+click rows for range
              </span>
            </div>
          </div>

          {/* War Roster Table ([1] -> [50]) */}
          {visibleParticipants.length === 0 ? (
            <div className="p-12 text-center">
              <Users className="w-8 h-8 mx-auto text-astral-300/30" />
              <p className="mt-2.5 text-sm text-astral-200">No participants match this filter</p>
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setViewFilter('all');
                }}
                className="mt-3 astral-btn-ghost text-xs py-1.5 px-3"
              >
                <X className="w-3.5 h-3.5" /> Reset filter
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="border-b border-astral-700/25 bg-space-900/60 text-[11px] font-semibold uppercase tracking-wider text-astral-300/60 select-none">
                    <th className="pl-4 pr-2 py-2.5 text-left w-10">
                      <button
                        type="button"
                        onClick={toggleAllVisible}
                        aria-label={allVisibleSelected ? 'Deselect shown' : 'Select shown'}
                        className={`w-5 h-5 rounded-md border flex items-center justify-center transition ${
                          allVisibleSelected
                            ? 'border-gold-400 bg-gold-400 text-space-950'
                            : selectedTags.size > 0
                              ? 'border-gold-400/60 bg-gold-400/15 text-gold-300'
                              : 'border-astral-400/40 hover:border-gold-400/60'
                        }`}
                      >
                        {allVisibleSelected && <Check className="w-3.5 h-3.5" strokeWidth={3} />}
                        {!allVisibleSelected && selectedTags.size > 0 && (
                          <span className="w-2 h-0.5 bg-gold-300 rounded-full" />
                        )}
                      </button>
                    </th>
                    <th className="px-2 py-2.5 text-left w-14">Pos</th>
                    <th className="px-2.5 py-2.5 text-left w-16">TH</th>
                    <th className="px-3 py-2.5 text-left">Player</th>
                    <th className="pl-3 pr-4 py-2.5 text-right">Discord</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-astral-700/15">
                  {visibleParticipants.map((p) => {
                    const isSelected = selectedTags.has(p.player_tag);
                    const thImg = getTownHallImage(p.town_hall);
                    const cleanId = cleanDiscordId(p.discord_id);
                    const sharedCount = cleanId ? (discordAccountCounts.get(cleanId) ?? 1) : 0;
                    const singleCopyKey = `row-${p.player_tag}`;

                    return (
                      <tr
                        key={p.player_tag}
                        onClick={(e) => handleRowToggle(p, e.shiftKey)}
                        aria-selected={isSelected}
                        className={`cursor-pointer select-none transition-colors group ${
                          isSelected
                            ? 'bg-gold-500/[0.09] hover:bg-gold-500/[0.14]'
                            : 'hover:bg-astral-600/[0.07]'
                        }`}
                      >
                        {/* Checkbox */}
                        <td className="pl-4 pr-2 py-2.5">
                          <span
                            className={`w-5 h-5 rounded-md border flex items-center justify-center transition ${
                              isSelected
                                ? 'border-gold-400 bg-gold-400 text-space-950 shadow-sm shadow-gold-400/30'
                                : 'border-astral-400/35 group-hover:border-gold-400/60'
                            }`}
                          >
                            {isSelected && <Check className="w-3.5 h-3.5" strokeWidth={3} />}
                          </span>
                        </td>

                        {/* War Roster Position [1]..[50] */}
                        <td className="px-2 py-2.5 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center justify-center min-w-[2.4rem] px-1.5 py-0.5 rounded-md font-mono text-xs font-bold tabular-nums border ${
                              isSelected
                                ? 'border-gold-400/50 bg-gold-500/20 text-gold-200'
                                : 'border-astral-700/40 bg-space-900/70 text-astral-200'
                            }`}
                          >
                            [{p.roster_position}]
                          </span>
                        </td>

                        {/* Town Hall */}
                        <td className="px-2.5 py-2.5 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            {thImg && (
                              <img
                                src={thImg}
                                alt={`TH ${p.town_hall}`}
                                className="w-6 h-6 object-contain drop-shadow shrink-0"
                              />
                            )}
                            <span className="font-mono text-xs text-astral-200">
                              {p.town_hall ?? '—'}
                            </span>
                          </div>
                        </td>

                        {/* Player Name + Tag */}
                        <td className="px-3 py-2.5 min-w-0">
                          <div className="font-semibold text-white leading-snug truncate">
                            {p.player_name}
                          </div>
                          <div className="font-mono text-[11px] text-gold-300/75">
                            {p.player_tag}
                          </div>
                        </td>

                        {/* Discord ID + Single Copy */}
                        <td className="pl-3 pr-4 py-2.5 text-right whitespace-nowrap">
                          {cleanId ? (
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {sharedCount > 1 && (
                                <span
                                  className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-astral-700/35 border border-astral-600/35 text-astral-200"
                                  title={`Same Discord ID linked to ${sharedCount} accounts in this war`}
                                >
                                  ×{sharedCount}
                                </span>
                              )}
                              <span className="font-mono text-xs text-astral-100 bg-space-900/75 border border-astral-700/40 px-2 py-0.5 rounded-md">
                                {cleanId}
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void copyToClipboard(`<@${cleanId}>`, singleCopyKey);
                                }}
                                className="p-1.5 rounded-lg border border-astral-700/35 bg-space-900/70 text-astral-200 hover:text-gold-300 hover:border-gold-400/40 transition"
                                title={`Copy <@${cleanId}>`}
                                aria-label={`Copy mention for ${p.player_name}`}
                              >
                                {copiedKey === singleCopyKey ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                              </button>
                            </div>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-amber-500/30 bg-amber-500/10 text-[11px] font-medium text-amber-300">
                              <UserX className="w-3 h-3" />
                              Unlinked
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="px-4 py-2.5 bg-space-900/50 border-t border-astral-700/20 flex items-center justify-between text-xs text-astral-300/60">
            <span>
              Showing <span className="text-white font-semibold">{visibleParticipants.length}</span> of{' '}
              <span className="text-white font-semibold">{participants.length}</span>
            </span>
            <span>
              <span className="text-gold-300 font-semibold">{selectedTags.size}</span> selected
            </span>
          </div>
        </section>

        {/* ─── RIGHT: Sticky Format Options & Mass Copy Studio ─── */}
        <aside className="lg:col-span-5 xl:col-span-4 lg:sticky lg:top-24 space-y-4">
          <div className="astral-card p-5 space-y-4 shadow-2xl shadow-space-950/70 border-gold-400/25">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-astral-700/30">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-gold-500/15 border border-gold-400/35 flex items-center justify-center text-gold-300">
                  <AtSign className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="font-display text-sm font-bold text-white">Mention Format &amp; Copy</h4>
                  <p className="text-[11px] text-astral-300/60">
                    {selectedTags.size} selected · {mentionCount} mention{mentionCount === 1 ? '' : 's'}
                  </p>
                </div>
              </div>
              {selectedTags.size > 0 && (
                <button
                  type="button"
                  onClick={clearAll}
                  className="text-xs text-astral-300/60 hover:text-rose-300 transition"
                >
                  Clear
                </button>
              )}
            </div>

            {/* 1. Layout Mode: Single Line vs Unique Line per Mention */}
            <div className="space-y-2">
              <span className="block text-[11px] font-semibold uppercase tracking-wider text-astral-300/60">
                1. Line Style
              </span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => updatePrefs({ layout: 'single_line' })}
                  className={`flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition ${
                    prefs.layout === 'single_line'
                      ? 'border-gold-400/55 bg-gold-500/15 text-white shadow-sm'
                      : 'border-astral-700/40 bg-space-900/60 text-astral-200 hover:border-astral-600/60 hover:text-white'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                    <WrapText className="w-3.5 h-3.5 text-gold-300" />
                    Single Line
                  </span>
                  <span className="text-[11px] text-astral-300/65 leading-tight">
                    Space-separated tags
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => updatePrefs({ layout: 'per_line' })}
                  className={`flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition ${
                    prefs.layout === 'per_line'
                      ? 'border-gold-400/55 bg-gold-500/15 text-white shadow-sm'
                      : 'border-astral-700/40 bg-space-900/60 text-astral-200 hover:border-astral-600/60 hover:text-white'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                    <AlignJustify className="w-3.5 h-3.5 text-gold-300" />
                    Unique Line
                  </span>
                  <span className="text-[11px] text-astral-300/65 leading-tight">
                    One mention per line
                  </span>
                </button>
              </div>
            </div>

            {/* 2. Format Modifiers */}
            <div className="space-y-2">
              <span className="block text-[11px] font-semibold uppercase tracking-wider text-astral-300/60">
                2. Format Options
              </span>

              <div className="space-y-1.5">
                {/* Pointer (- ) at start of line */}
                <label
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5 cursor-pointer select-none transition ${
                    prefs.layout === 'per_line' && prefs.usePointer
                      ? 'border-gold-400/45 bg-gold-500/10'
                      : 'border-astral-700/35 bg-space-900/50 hover:border-astral-600/50'
                  }`}
                >
                  <div className="min-w-0">
                    <span className="flex items-center gap-1.5 text-xs font-medium text-white">
                      <List className="w-3.5 h-3.5 text-gold-300 shrink-0" />
                      Pointer at start of line
                    </span>
                    <span className="block font-mono text-[11px] text-astral-300/60 mt-0.5">
                      - &lt;@id&gt; (unique line mode)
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

                {/* War Position [1] */}
                <label
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5 cursor-pointer select-none transition ${
                    prefs.includePosition
                      ? 'border-gold-400/45 bg-gold-500/10'
                      : 'border-astral-700/35 bg-space-900/50 hover:border-astral-600/50'
                  }`}
                >
                  <div className="min-w-0">
                    <span className="block text-xs font-medium text-white">
                      Include war position <span className="font-mono text-gold-300">[1]</span>
                    </span>
                    <span className="block font-mono text-[11px] text-astral-300/60 mt-0.5">
                      &lt;@id&gt;{prefs.includePlayerName ? ' Name' : ''} [1]
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={prefs.includePosition}
                    onChange={(e) => updatePrefs({ includePosition: e.target.checked })}
                    className="h-4 w-4 rounded accent-gold-400 shrink-0"
                  />
                </label>

                {/* Optional In-Game Player Name */}
                <label
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5 cursor-pointer select-none transition ${
                    prefs.includePlayerName
                      ? 'border-gold-400/45 bg-gold-500/10'
                      : 'border-astral-700/35 bg-space-900/50 hover:border-astral-600/50'
                  }`}
                >
                  <div className="min-w-0">
                    <span className="block text-xs font-medium text-white">
                      Include in-game name
                    </span>
                    <span className="block font-mono text-[11px] text-astral-300/60 mt-0.5">
                      &lt;@id&gt; PlayerName{prefs.includePosition ? ' [1]' : ''}
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={prefs.includePlayerName}
                    onChange={(e) => updatePrefs({ includePlayerName: e.target.checked })}
                    className="h-4 w-4 rounded accent-gold-400 shrink-0"
                  />
                </label>

                {/* Deduplicate Same Discord User */}
                <label
                  className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5 cursor-pointer select-none transition ${
                    prefs.dedupeUsers
                      ? 'border-astral-500/40 bg-astral-500/10'
                      : 'border-astral-700/35 bg-space-900/50 hover:border-astral-600/50'
                  }`}
                >
                  <div className="min-w-0">
                    <span className="block text-xs font-medium text-white">
                      Merge duplicate Discord IDs
                    </span>
                    <span className="block text-[11px] text-astral-300/60 mt-0.5">
                      Mention multi-account owners once
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={prefs.dedupeUsers}
                    onChange={(e) => updatePrefs({ dedupeUsers: e.target.checked })}
                    className="h-4 w-4 rounded accent-gold-400 shrink-0"
                  />
                </label>
              </div>
            </div>

            {/* 3. Live Preview */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-astral-300/60">
                <span className="font-semibold uppercase tracking-wider">Preview</span>
                <span
                  className={`font-mono tabular-nums ${
                    formattedOutput.length > DISCORD_CHAR_LIMIT ? 'text-amber-300 font-semibold' : ''
                  }`}
                >
                  {formattedOutput.length.toLocaleString()} / 2,000 chars
                </span>
              </div>
              <pre className="min-h-[5.5rem] max-h-52 overflow-y-auto rounded-xl bg-space-950/90 border border-astral-700/40 p-3 font-mono text-xs text-astral-100 whitespace-pre-wrap break-all leading-relaxed">
                {formattedOutput ||
                  (selectedTags.size > 0
                    ? 'Selected player(s) do not have linked Discord IDs.'
                    : 'Select participants on the war roster to preview mentions...')}
              </pre>
            </div>

            {/* Unlinked warning if any selected participant lacks a Discord ID */}
            {selectedUnlinked.length > 0 && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 flex items-start gap-2">
                <UserX className="w-4 h-4 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <span className="font-semibold">{selectedUnlinked.length} unlinked skipped:</span>{' '}
                  <span className="text-amber-200/80">
                    {selectedUnlinked.map((p) => `${p.player_name} [${p.roster_position}]`).join(', ')}
                  </span>
                </div>
              </div>
            )}

            {/* 4. Primary Copy Button(s) */}
            {discordChunks.length <= 1 ? (
              <button
                type="button"
                disabled={!formattedOutput.trim()}
                onClick={() => void copyToClipboard(formattedOutput, 'copy-all')}
                className={`astral-btn-primary w-full py-3 text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed ${
                  copiedKey === 'copy-all'
                    ? '!from-emerald-600 !to-emerald-500 shadow-emerald-950/60'
                    : ''
                }`}
              >
                {copiedKey === 'copy-all' ? (
                  <>
                    <Check className="w-4 h-4" />
                    <span>Copied to Clipboard!</span>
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
              <div className="space-y-2">
                <p className="text-[11px] text-amber-300/90 text-center">
                  Over Discord&rsquo;s 2,000-char limit — split into {discordChunks.length} safe parts:
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {discordChunks.map((chunk, idx) => {
                    const key = `copy-chunk-${idx}`;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => void copyToClipboard(chunk, key)}
                        className={`astral-btn-primary py-2.5 text-xs ${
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
                              Copy Part {idx + 1}/{discordChunks.length}
                            </span>
                          </>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Compact Mobile Floating Copy Bar (< lg screens) */}
      {selectedTags.size > 0 && (
        <div className="fixed bottom-4 left-4 right-4 z-30 lg:hidden">
          <div className="rounded-2xl border border-gold-400/40 bg-space-900/95 backdrop-blur-xl px-4 py-3 shadow-2xl shadow-space-950 flex items-center justify-between gap-3">
            <div className="text-xs min-w-0">
              <p className="font-semibold text-white truncate">
                {selectedTags.size} selected · {mentionCount} mention{mentionCount === 1 ? '' : 's'}
              </p>
              <p className="text-[11px] text-astral-300/65 truncate">
                {prefs.layout === 'per_line'
                  ? `${prefs.usePointer ? 'Pointer (- )' : 'Unique line'}${prefs.includePosition ? ' · [pos]' : ''}`
                  : `Single line${prefs.includePosition ? ' · [pos]' : ''}`}
              </p>
            </div>
            <button
              type="button"
              disabled={!formattedOutput.trim()}
              onClick={() =>
                void copyToClipboard(discordChunks[0] ?? formattedOutput, 'copy-mobile')
              }
              className={`astral-btn-primary py-2 px-4 text-xs shrink-0 disabled:opacity-40 ${
                copiedKey === 'copy-mobile' ? '!from-emerald-600 !to-emerald-500' : ''
              }`}
            >
              {copiedKey === 'copy-mobile' ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>{discordChunks.length > 1 ? 'Copy Part 1' : 'Copy'}</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
