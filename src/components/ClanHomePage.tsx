import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AtSign,
  CopyIcon,
  LoaderCircle,
  Plus,
  RefreshCw,
  Save,
  Shield,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { supabase } from '@/supabaseClient';
import type { ClanRosterPlayer } from '@/types';
import { ROLE_OPTIONS } from '@/types';
import { commitIfChanged, useLiveRefresh } from '@/hooks/useLiveRefresh';
import { LiveRefreshButton } from '@/components/LiveRefreshButton';
import { notifyTablesChanged } from '@/lib/liveSync';
import ClanWarMentionsPanel from '@/components/ClanWarMentionsPanel';

const ROLE_STYLES: Record<string, string> = {
  Leader: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  'Co-Leader': 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  Rep: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  Staff: 'bg-astral-500/15 text-astral-300 border-astral-500/30',
  Elder: 'bg-astral-500/15 text-astral-300 border-astral-500/30',
  Member: 'bg-astral-500/15 text-astral-300 border-astral-500/30',
  Filler: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
};

const STATUS_STYLES: Record<string, string> = {
  'All good': 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  'Missing from Clan': 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  'Role Mismatch': 'bg-amber-500/15 text-amber-300 border-amber-500/30',
};

interface ClanHomePageProps {
  clanTag: string;
  clanName: string;
  canEdit?: boolean;
}

/**
 * Days since the player joined, computed live from join_date.
 * Compares calendar dates so the count flips at midnight, not at the join time of day.
 */
function daysSince(joinDate: string | null | undefined): number | null {
  if (!joinDate) return null;
  const joined = new Date(joinDate);
  if (Number.isNaN(joined.getTime())) return null;
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const start = Date.UTC(joined.getUTCFullYear(), joined.getUTCMonth(), joined.getUTCDate());
  return Math.max(0, Math.floor((today - start) / MS_PER_DAY));
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!value.trim()) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard not available
    }
  };

  return (
    <button
      onClick={handleCopy}
      className="opacity-0 group-hover:opacity-100 transition-opacity p-1 rounded hover:bg-astral-700/30"
      title="Copy to clipboard"
    >
      {copied ? (
        <CopyIcon className="w-3.5 h-3.5 text-emerald-400" />
      ) : (
        <CopyIcon className="w-3.5 h-3.5 text-astral-300/60 hover:text-gold-400" />
      )}
    </button>
  );
}

export default function ClanHomePage({ clanTag, clanName, canEdit = true }: ClanHomePageProps) {
  // Fallback: read clan_tag from URL query params (?clan_tag=#TAG)
  const [urlClanTag, setUrlClanTag] = useState<string>('');

  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const tag = params.get('clan_tag');
      if (tag) {
        setUrlClanTag(tag);
      }
    } catch {
      // ignore
    }
  }, []);

  const resolvedClanTag = clanTag || urlClanTag;

  const [players, setPlayers] = useState<ClanRosterPlayer[]>([]);
  const [activeTab, setActiveTab] = useState<'roster' | 'war-mentions'>('roster');
  const [warSummary, setWarSummary] = useState<{
    loaded: boolean;
    inWar: boolean;
    total: number;
    selected: number;
  }>({ loaded: false, inWar: false, total: 0, selected: 0 });
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [editingMode, setEditingMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add player form state
  const [showAddPlayer, setShowAddPlayer] = useState(false);
  const [addPlayerTag, setAddPlayerTag] = useState('');
  const [addingPlayer, setAddingPlayer] = useState(false);

  // Edit form state
  const [editingValues, setEditingValues] = useState<Record<string, { tag: string; role: string; joinDate: string; warWeight: string }>>({});
  const [pendingDeleteTag, setPendingDeleteTag] = useState<string | null>(null);
  const [deletingTag, setDeletingTag] = useState<string | null>(null);
  const playersSigRef = useRef<string | null>(null);

  const loadRoster = useCallback(async (opts?: { silent?: boolean }): Promise<boolean> => {
    const silent = opts?.silent ?? false;
    if (!supabase) {
      if (!silent) {
        setError('Supabase is not configured.');
        setLoading(false);
      }
      return false;
    }
    if (!resolvedClanTag || !resolvedClanTag.trim()) {
      if (!silent) {
        setError('Clan tag is required. Please select a clan from the sidebar.');
        setLoading(false);
      }
      return false;
    }
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch(`/api/clan-roster?clan_tag=${encodeURIComponent(resolvedClanTag)}`, {
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        players?: ClanRosterPlayer[];
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Failed to load roster (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Failed to load roster.');
      return commitIfChanged(playersSigRef, body.players ?? [], setPlayers);
    } catch (err) {
      if (!silent) {
        setError(err instanceof Error ? err.message : 'Failed to load roster.');
      }
      return false;
    } finally {
      if (!silent) setLoading(false);
    }
  }, [resolvedClanTag]);

  const live = useLiveRefresh({
    onRefresh: () => loadRoster({ silent: true }),
    tables: ['clan_players', 'war_weights', 'family_clans'],
    intervalMs: 20_000,
    paused: editingMode || saving || syncing || addingPlayer || Boolean(deletingTag) || Boolean(pendingDeleteTag),
    pauseReason: editingMode ? 'Auto-refresh paused while editing roster' : 'Roster action in progress',
    enabled: Boolean(resolvedClanTag),
    publishGlobal: activeTab === 'roster',
  });

  const syncRoster = async () => {
    if (!supabase || syncing) return;
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch('/api/sync-clan-roster', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ clan_tag: resolvedClanTag }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        updated?: number;
        clan_name?: string;
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Sync failed (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Sync failed.');
      setNotice(`Synced ${body.updated ?? 0} player(s) for ${body.clan_name ?? clanName}.`);
      await loadRoster({ silent: true });
      live.markUpdated(true);
      notifyTablesChanged(['clan_players', 'cwl_entries', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed.');
    } finally {
      setSyncing(false);
    }
  };

  const addPlayer = async () => {
    if (!supabase || addingPlayer) return;
    const tag = addPlayerTag.trim();
    if (!tag) {
      setError('Player tag is required.');
      return;
    }
    setAddingPlayer(true);
    setError(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch('/api/add-clan-player', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ clan_tag: resolvedClanTag, player_tag: tag }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Add failed (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Add failed.');
      setNotice(`Player added to ${clanName}.`);
      setAddPlayerTag('');
      setShowAddPlayer(false);
      await loadRoster({ silent: true });
      live.markUpdated(true);
      notifyTablesChanged(['clan_players', 'cwl_entries', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Add failed.');
    } finally {
      setAddingPlayer(false);
    }
  };

  const startEdit = () => {
    const values: Record<string, { tag: string; role: string; joinDate: string; warWeight: string }> = {};
    for (const player of players) {
      values[player.id] = {
        tag: player.player_tag.replace(/^#/, ''),
        role: player.role ?? '',
        joinDate: player.join_date ? new Date(player.join_date).toISOString().split('T')[0] : '',
        warWeight: String(player.war_weight ?? 0),
      };
    }
    setEditingValues(values);
    setEditingMode(true);
    setError(null);
  };

  const cancelEdit = () => {
    setEditingMode(false);
    setEditingValues({});
  };

  const updateEditingValue = (id: string, field: 'tag' | 'role' | 'joinDate' | 'warWeight', value: string) => {
    setEditingValues((current) => ({
      ...current,
      [id]: { ...current[id], [field]: value },
    }));
  };

  const saveEdits = async () => {
    if (!supabase || saving) return;
    const updates = players
      .filter((player) => {
        const draft = editingValues[player.id];
        return draft && (
          draft.tag.trim() !== player.player_tag.replace(/^#/, '') ||
          draft.role.trim() !== (player.role ?? '') ||
          draft.joinDate !== (player.join_date ? new Date(player.join_date).toISOString().split('T')[0] : '')
        );
      })
      .map((player) => {
        const draft = editingValues[player.id];
        return {
          player_tag: player.player_tag,
          new_player_tag: `#${draft.tag.trim()}`,
          role: draft.role.trim(),
          join_date: draft.joinDate.trim(),
        };
      });
    const weightUpdates = players
      .filter((player) => {
        const draft = editingValues[player.id];
        return draft && draft.warWeight.trim() !== String(player.war_weight ?? 0);
      })
      .map((player) => ({
        player_tag: player.player_tag,
        war_weight: Number(editingValues[player.id].warWeight.trim()),
        raw: editingValues[player.id].warWeight.trim(),
      }));

    if (updates.length === 0 && weightUpdates.length === 0) {
      cancelEdit();
      return;
    }

    if (updates.some((update) => !update.new_player_tag || !update.role || !update.join_date)) {
      setError('Every player must have a tag, role, and join date.');
      return;
    }
    if (weightUpdates.some((w) => !w.raw || !Number.isInteger(w.war_weight) || w.war_weight < 0 || w.war_weight % 5 !== 0)) {
      setError('War weight must be a whole number of 0 or greater, divisible by 5.');
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const headers = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      let updatedCount = 0;
      if (updates.length > 0) {
        const response = await fetch('/api/edit-clan-players', {
          method: 'POST',
          headers,
          body: JSON.stringify({ clan_tag: resolvedClanTag, updates }),
        });
        const body = (await response.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          updated?: number;
          failed?: string[];
        };
        if (!response.ok) throw new Error(body.error || `Batch update failed (HTTP ${response.status}).`);
        if (!body.ok) throw new Error(body.error || 'Batch update failed.');
        if (body.failed?.length) throw new Error(`Could not update: ${body.failed.join(', ')}`);
        updatedCount = body.updated ?? updates.length;
      }
      // Weight edits go after tag edits in a single batch call (one clan-level audit log entry)
      if (weightUpdates.length > 0) {
        const batchPayload = weightUpdates.map((w) => {
          const tagUpdate = updates.find((u) => u.player_tag === w.player_tag);
          return {
            player_tag: tagUpdate?.new_player_tag ?? w.player_tag,
            value: w.war_weight / 5,
          };
        });
        const response = await fetch('/api/edit-war-weights', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            clan_tag: resolvedClanTag,
            updates: batchPayload,
          }),
        });
        const wb = (await response.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          failed?: string[];
        };
        if (!response.ok || !wb.ok) throw new Error(wb.error || 'War weight batch update failed.');
        if (wb.failed?.length) throw new Error(`Could not update war weight for: ${wb.failed.join(', ')}`);
        for (const w of weightUpdates) {
          if (!updates.some((u) => u.player_tag === w.player_tag)) updatedCount += 1;
        }
      }
      setNotice(`Updated ${updatedCount} player(s).`);
      cancelEdit();
      await loadRoster({ silent: true });
      live.markUpdated(true);
      notifyTablesChanged(['clan_players', 'war_weights', 'cwl_entries', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch update failed.');
    } finally {
      setSaving(false);
    }
  };

  const deletePlayer = async (playerTag: string) => {
    if (!supabase) return;
    setDeletingTag(playerTag);
    setError(null);
    setPendingDeleteTag(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch('/api/delete-clan-player', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ clan_tag: resolvedClanTag, player_tag: playerTag }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Delete failed (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Delete failed.');
      setNotice(`Player ${playerTag} removed from roster.`);
      await loadRoster({ silent: true });
      live.markUpdated(true);
      notifyTablesChanged(['clan_players', 'strikes_confirmed', 'cwl_entries', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setDeletingTag(null);
    }
  };

  useEffect(() => {
    playersSigRef.current = null;
    setEditingMode(false);
    setEditingValues({});
    setWarSummary({ loaded: false, inWar: false, total: 0, selected: 0 });
    void loadRoster({ silent: false }).then(() => live.markUpdated(false));
  }, [resolvedClanTag, loadRoster]);

  return (
    <main className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 py-6 pb-16 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <Shield className="w-6 h-6 text-gold-400" />
            <h2 className="font-display text-2xl font-bold text-white">{clanName}</h2>
            <p className="text-xs text-gold-400/80 font-mono">{clanTag}</p>
          </div>
          <p className="mt-1 text-sm text-astral-300/60">
            {activeTab === 'roster'
              ? 'Website roster validated against the current in-game roster. Join Date is hidden but drives Days in Clan.'
              : 'Fetch the live in-game war lineup (#1–#50) on demand and copy mass Discord mentions.'}
          </p>
        </div>

        {activeTab === 'roster' && (
          <div className="flex flex-wrap items-center gap-3 self-start sm:self-auto">
            <LiveRefreshButton live={live} disabled={editingMode} />
            {canEdit && (
              <>
                <button
                  onClick={() => {
                    if (editingMode) {
                      if (Object.keys(editingValues).length > 0) void saveEdits();
                    } else {
                      startEdit();
                    }
                  }}
                  disabled={syncing || saving || players.length === 0}
                  className="astral-btn-primary"
                  title={editingMode ? 'Save all roster changes' : 'Enable roster editing'}
                >
                  {saving ? <LoaderCircle className="w-4 h-4 animate-spin" /> : editingMode ? <Save className="w-4 h-4" /> : null}
                  {saving ? 'Saving...' : editingMode ? 'Save Changes' : 'Edit'}
                </button>
                {editingMode && (
                  <button
                    onClick={cancelEdit}
                    disabled={saving}
                    className="astral-btn-ghost"
                    title="Discard roster edits"
                  >
                    <X className="w-4 h-4" /> Cancel
                  </button>
                )}
                <button
                  onClick={() => void syncRoster()}
                  disabled={syncing || editingMode}
                  className="astral-btn-ghost" title="Validate website players against the current CoC roster">
                  {syncing ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                  {syncing ? 'Validating...' : 'Validate Roster'}
                </button>
                <button
                  onClick={() => setShowAddPlayer((prev) => !prev)}
                  className="astral-btn-primary" title="Add player to roster">
                  <Plus className="w-4 h-4" /> Add Player
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Sub-Page Switcher within Clan Home: Clan Roster | War Mentions */}
      <div className="flex flex-wrap items-center gap-2 border-b border-astral-700/30 pb-3">
        <button
          type="button"
          onClick={() => setActiveTab('roster')}
          className={`inline-flex items-center gap-2.5 px-4 py-2.5 rounded-xl text-sm font-medium border transition ${
            activeTab === 'roster'
              ? 'bg-gold-400/15 border-gold-400/45 text-gold-200 shadow-lg shadow-space-950/40'
              : 'bg-space-900/40 border-astral-700/30 text-astral-300/70 hover:text-white hover:border-astral-600/50'
          }`}
        >
          <Users className="w-4 h-4" />
          <span>Clan Roster</span>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-space-950/60 text-astral-300/75 tabular-nums">
            {loading ? '…' : `${players.length} members`}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('war-mentions')}
          className={`inline-flex items-center gap-2.5 px-4 py-2.5 rounded-xl text-sm font-medium border transition ${
            activeTab === 'war-mentions'
              ? 'bg-gold-400/15 border-gold-400/45 text-gold-200 shadow-lg shadow-space-950/40'
              : 'bg-space-900/40 border-astral-700/30 text-astral-300/70 hover:text-white hover:border-astral-600/50'
          }`}
        >
          <AtSign className="w-4 h-4" />
          <span>War Mentions</span>
          <span
            className={`text-[11px] px-2 py-0.5 rounded-full tabular-nums ${
              warSummary.loaded && warSummary.inWar && warSummary.selected > 0
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 font-semibold'
                : 'bg-space-950/60 text-astral-300/75'
            }`}
          >
            {warSummary.loaded
              ? warSummary.inWar
                ? warSummary.selected > 0
                  ? `${warSummary.selected}/${warSummary.total} selected`
                  : `${warSummary.total} in war`
                : 'Not in war'
              : 'Mass Ping'}
          </span>
        </button>
      </div>

      {/* War Mentions Sub-View (kept mounted per clan so fetched war & selections persist across tab switches) */}
      <div className={activeTab === 'war-mentions' ? 'block' : 'hidden'}>
        <ClanWarMentionsPanel
          key={resolvedClanTag}
          clanTag={resolvedClanTag}
          clanName={clanName}
          onWarSummaryChange={setWarSummary}
        />
      </div>

      {activeTab === 'roster' && (
        <>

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
        <div className="flex items-start gap-3 p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-200">
          <Star className="w-5 h-5 flex-shrink-0 mt-0.5" />
          <p className="text-sm flex-1">{notice}</p>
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

      {pendingDeleteTag && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Confirm removal">
          <div
            className="absolute inset-0 bg-space-950/70 backdrop-blur-sm"
            onClick={() => setPendingDeleteTag(null)}
            aria-hidden="true"
          />
          <div className="relative bg-space-800 border border-astral-700/30 rounded-2xl p-6 w-full max-w-sm text-center shadow-2xl shadow-space-950">
            <div className="mx-auto w-12 h-12 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center">
              <Trash2 className="w-6 h-6 text-rose-300" />
            </div>
            <h3 className="mt-4 font-display text-lg font-bold text-white">Remove player from roster?</h3>
            <p className="mt-2 text-sm text-astral-200/70">
              <span className="font-mono text-gold-300">{pendingDeleteTag}</span> will be removed from this clan's roster. This cannot be undone.
            </p>
            <div className="mt-5 grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setPendingDeleteTag(null)}
                className="astral-btn-ghost justify-center"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void deletePlayer(pendingDeleteTag!)}
                disabled={deletingTag === pendingDeleteTag}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/15 px-4 py-2.5 text-sm font-semibold text-rose-200 transition hover:bg-rose-500/25"
              >
                {deletingTag === pendingDeleteTag ? (
                  <LoaderCircle className="w-4 h-4 animate-spin" />
                ) : (
                  <Trash2 className="w-4 h-4" />
                )}
                Remove
              </button>
            </div>
          </div>
        </div>
      )}

      {canEdit && showAddPlayer && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void addPlayer();
          }}
          className="astral-card p-5 md:max-w-lg"
        >
          <div className="flex items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2 text-gold-300 font-medium">
              <Plus className="w-4 h-4" /> Add Player
            </div>
            <button
              type="button"
              onClick={() => setShowAddPlayer(false)}
              className="p-2 text-astral-300/70 hover:text-white rounded-lg" title="Close add player panel">
              <X className="w-4 h-4" />
            </button>
          </div>
          <label className="text-sm text-astral-200">Player Tag <span className="text-rose-300">*</span>
            <input
              required
              maxLength={15}
              value={addPlayerTag}
              onChange={(e) => setAddPlayerTag(e.target.value.toUpperCase())}
              placeholder="#PLAYER"
              className="astral-input mt-1.5 w-full uppercase font-mono"
            />
          </label>
          <p className="mt-2 text-xs text-astral-300/50">
            Player stats (name, town hall, role) will be fetched automatically from the CoC API.
          </p>
          <button type="submit" disabled={addingPlayer} className="astral-btn-primary mt-4 w-full">
            {addingPlayer ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
            {addingPlayer ? 'Adding...' : 'Add Player'}
          </button>
        </form>
      )}

      {loading ? (
        <div className="astral-card p-12 text-center text-astral-300/60">
          <LoaderCircle className="w-6 h-6 animate-spin mx-auto" />
          <p className="mt-3 text-sm">Loading roster...</p>
        </div>
      ) : players.length === 0 ? (
        <div className="astral-card p-12 text-center">
          <Shield className="w-8 h-8 mx-auto text-astral-300/40" />
          <p className="mt-3 text-astral-200">No roster data yet.</p>
          <p className="mt-1 text-sm text-astral-300/50">Click "Validate Roster" to check website players against the CoC API.</p>
        </div>
      ) : (
        <div className="astral-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-space-700/40">
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium w-12">#</th>
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium">Player Name</th>
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium">Player Tag</th>
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium">Discord ID</th>
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium">Town Hall</th>
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium">Role</th>
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium">Status</th>
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium">Days in Clan</th>
                  <th className="px-4 py-3 text-center text-astral-300/60 font-medium">War Weight</th>
                  {editingMode && (
                    <th className="px-4 py-3 text-center text-astral-300/60 font-medium w-12">Remove</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {players.map((player, idx) => {
                  return (
                    <tr
                      key={player.id}
                      className="border-t border-astral-700/15 hover:bg-astral-700/10 transition-colors group"
                    >
                      {editingMode ? (
                        <EditRow
                          player={player}
                          index={idx + 1}
                          roles={ROLE_OPTIONS}
                          values={editingValues[player.id]}
                          onChange={(field, value) => updateEditingValue(player.id, field, value)}
                          onDelete={canEdit ? () => setPendingDeleteTag(player.player_tag) : undefined}
                          isDeleting={deletingTag === player.player_tag}
                        />
                      ) : (
                        <ViewRow
                          player={player}
                          index={idx + 1}
                        />
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="px-6 py-3 bg-space-900/40 border-t border-astral-700/20 text-xs text-astral-300/50">
            Showing {players.length} member(s)
          </div>
        </div>
      )}
        </>
      )}
    </main>
  );
}

function ViewRow({ player, index }: { player: ClanRosterPlayer; index: number }) {
  return (
    <>
      <td className="px-4 py-3 text-center text-astral-300/40 font-mono text-xs">
        {index}
      </td>
      <td className="px-4 py-3 text-center text-astral-100 font-medium">{player.player_name}</td>
      <td className="px-4 py-3 text-center">
        <div className="flex items-center justify-center gap-1.5">
          <span className="font-mono text-astral-200">{player.player_tag}</span>
          {player.player_tag && <CopyButton value={player.player_tag} />}
        </div>
      </td>
      <td className="px-4 py-3 text-center">
        <div className="flex items-center justify-center gap-1.5">
          <span className="text-astral-200">{player.discord_id || '—'}</span>
          {player.discord_id && <CopyButton value={`<@${player.discord_id}>`} />}
        </div>
      </td>
      <td className="px-4 py-3 text-center text-astral-100">{player.town_hall ?? '—'}</td>
      <td className="px-4 py-3 text-center">
        <span
          className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium border ${
            ROLE_STYLES[player.role ?? ''] || 'bg-astral-500/15 text-astral-300 border-astral-500/30'
          }`}
        >
          {player.role || '—'}
        </span>
      </td>
      <td className="px-4 py-3 text-center">
        <span
          className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium border ${
            STATUS_STYLES[player.status ?? ''] || 'bg-astral-500/15 text-astral-300 border-astral-500/30'
          }`}
        >
          {player.status || '—'}
        </span>
      </td>
      <td className="px-4 py-3 text-center text-astral-100 font-mono">{daysSince(player.join_date) ?? '—'}</td>
      <td className="px-4 py-3 text-center text-astral-100 font-mono text-gold-300">
        {player.war_weight ?? '—'}
      </td>
    </>
  );
}

function EditRow({
  player,
  index,
  roles,
  values,
  onChange,
  onDelete,
  isDeleting,
}: {
  player: ClanRosterPlayer;
  index: number;
  roles: string[];
  values?: { tag: string; role: string; joinDate: string; warWeight: string };
  onChange: (field: 'tag' | 'role' | 'joinDate' | 'warWeight', value: string) => void;
  onDelete?: (playerTag: string) => void;
  isDeleting: boolean;
}) {
  if (!values) return null;

  return (
    <>
      <td className="px-4 py-3 text-center text-astral-300/40 font-mono text-xs">{index}</td>
      <td className="px-4 py-3 text-center text-astral-100 font-medium">{player.player_name}</td>
      <td className="px-4 py-3 text-center">
        <input
          type="text"
          value={values.tag}
          onChange={(event) => onChange('tag', event.target.value.toUpperCase())}
          className="astral-input w-full text-center text-xs uppercase font-mono"
          placeholder="TAG"
        />
      </td>
      <td className="px-4 py-3 text-center">
        <div className="flex items-center justify-center gap-1.5">
          <span className="text-astral-200">{player.discord_id || '—'}</span>
          {player.discord_id && <CopyButton value={`<@${player.discord_id}>`} />}
        </div>
      </td>
      <td className="px-4 py-3 text-center text-astral-100">{player.town_hall ?? '—'}</td>
      <td className="px-4 py-3 text-center">
        <select
          value={values.role}
          onChange={(event) => onChange('role', event.target.value)}
          className="astral-input w-full text-center text-xs"
        >
          {roles.map((role) => (
            <option key={role} value={role}>
              {role}
            </option>
          ))}
        </select>
      </td>
      <td className="px-4 py-3 text-center">
        <span
          className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium border ${
            STATUS_STYLES[player.status ?? ''] || 'bg-astral-500/15 text-astral-300 border-astral-500/30'
          }`}
        >
          {player.status || '—'}
        </span>
      </td>
      <td className="px-4 py-3 text-center text-astral-100 font-mono">
        <input
          type="date"
          value={values.joinDate}
          onChange={(event) => onChange('joinDate', event.target.value)}
          className="astral-input w-full text-center text-xs"
        />
      </td>
      <td className="px-4 py-3 text-center text-astral-100 font-mono text-gold-300">
        <input
          type="number"
          min="0"
          step="1000"
          value={values.warWeight}
          onChange={(event) => onChange('warWeight', event.target.value)}
          className="astral-input w-24 text-center text-xs"
          aria-label={`War weight for ${player.player_name}`}
        />
      </td>
      <td className="px-4 py-3 text-center">
        {onDelete && (
          <button
            type="button"
            onClick={() => void onDelete(player.player_tag)}
            disabled={isDeleting}
            className="p-2 text-rose-300/70 hover:text-rose-200 hover:bg-rose-500/10 rounded-lg transition"
            title={`Remove ${player.player_name} from roster`}
          >
            {isDeleting ? (
              <LoaderCircle className="w-4 h-4 animate-spin" />
            ) : (
              <Trash2 className="w-4 h-4" />
            )}
          </button>
        )}
      </td>
    </>
  );
}