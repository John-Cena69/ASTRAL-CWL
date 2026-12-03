import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Clock3,
  CopyIcon,
  LoaderCircle,
  RefreshCw,
  Save,
  Shield,
  Swords,
  Star,
  X,
} from 'lucide-react';
import { supabase } from '@/supabaseClient';
import type { ClanWarWeight } from '@/types';
import { commitIfChanged, useLiveRefresh } from '@/hooks/useLiveRefresh';
import { LiveRefreshButton } from '@/components/LiveRefreshButton';
import { notifyTablesChanged } from '@/lib/liveSync';

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

interface ClanWarWeightsPageProps {
  clanTag: string;
  clanName: string;
  canEdit?: boolean;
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

export default function ClanWarWeightsPage({ clanTag, clanName, canEdit = true }: ClanWarWeightsPageProps) {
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

  const [weights, setWeights] = useState<ClanWarWeight[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editingMode, setEditingMode] = useState(false);
  const [editingValue, setEditingValue] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const weightsSigRef = useRef<string | null>(null);

  const loadWeights = useCallback(async (opts?: { silent?: boolean }): Promise<boolean> => {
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
      const response = await fetch(`/api/war-weights?clan_tag=${encodeURIComponent(resolvedClanTag)}`, {
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        weights?: ClanWarWeight[];
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Failed to load war weights (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Failed to load war weights.');
      return commitIfChanged(weightsSigRef, body.weights ?? [], setWeights);
    } catch (err) {
      if (!silent) {
        setError(err instanceof Error ? err.message : 'Failed to load war weights.');
      }
      return false;
    } finally {
      if (!silent) setLoading(false);
    }
  }, [resolvedClanTag]);

  const live = useLiveRefresh({
    onRefresh: () => loadWeights({ silent: true }),
    tables: ['war_weights', 'clan_players'],
    intervalMs: 20_000,
    paused: editingMode || saving || syncing,
    pauseReason: editingMode ? 'Auto-refresh paused while editing war weights' : 'Sync in progress',
    enabled: Boolean(resolvedClanTag),
  });

  const syncWeights = async () => {
    if (!supabase || syncing) return;
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch('/api/sync-war-weights', {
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
        state?: string;
        error?: string;
      };
      if (!response.ok) throw new Error(body.error || `Sync failed (HTTP ${response.status}).`);
      if (!body.ok) throw new Error(body.error || 'Sync failed.');
      setNotice(`Synced ${body.updated ?? 0} war weight(s) for ${clanName}.`);
      setEditingMode(false);
      setEditingValue({});
      await loadWeights({ silent: true });
      live.markUpdated(true);
      notifyTablesChanged(['war_weights', 'clan_players', 'cwl_entries', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed.');
    } finally {
      setSyncing(false);
    }
  };

  const saveValues = async () => {
    if (!supabase || saving) return;
    const updates = weights
      .filter((weight) => Object.prototype.hasOwnProperty.call(editingValue, weight.id))
      .map((weight) => ({
        player_tag: weight.player_tag,
        rawValue: editingValue[weight.id]?.trim() ?? '',
        value: Number(editingValue[weight.id]?.trim()),
      }));
    if (updates.length === 0) return;
    if (updates.some((update) => !update.rawValue || !Number.isInteger(update.value) || update.value < 0)) {
      setError('Every value must be a whole number of 0 or greater.');
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch('/api/edit-war-weights', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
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
      setNotice(`Updated ${body.updated ?? updates.length} war weight(s).`);
      setEditingMode(false);
      setEditingValue({});
      await loadWeights({ silent: true });
      live.markUpdated(true);
      notifyTablesChanged(['war_weights', 'clan_players', 'cwl_entries', 'audit_log'], false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch update failed.');
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    weightsSigRef.current = null;
    setEditingMode(false);
    setEditingValue({});
    void loadWeights({ silent: false }).then(() => live.markUpdated(false));
  }, [resolvedClanTag, loadWeights]);

  const totalWeight = weights.reduce((sum, w) => sum + (w.war_weight ?? 0), 0);
  const hasChanges = Object.keys(editingValue).length > 0;

  return (
    <main className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 py-6 pb-16 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <Swords className="w-6 h-6 text-gold-400" />
            <h2 className="font-display text-2xl font-bold text-white">{clanName} — War Weights</h2>
            <p className="text-xs text-gold-400/80 font-mono">{clanTag}</p>
          </div>
          <p className="mt-1 text-sm text-astral-300/60">
            Edit values directly in the table, then save all changes together. WAR WEIGHT = VALUE × 5.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 self-start sm:self-auto">
          <LiveRefreshButton live={live} disabled={editingMode} />
          {canEdit && (
            <>
              <button
                onClick={() => void syncWeights()}
                disabled={syncing || saving}
                className="astral-btn-ghost" title="Sync war weights from current CoC war">
                {syncing ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                {syncing ? 'Syncing...' : 'Sync from War'}
              </button>
              <button
                onClick={() => {
                  if (editingMode && hasChanges) {
                    void saveValues();
                  } else {
                    setEditingMode((enabled) => !enabled);
                    if (editingMode) setEditingValue({});
                  }
                }}
                disabled={saving || syncing}
                className="astral-btn-primary"
                title={editingMode && hasChanges ? 'Save all edited war weights' : 'Enable editing'}
              >
                {saving ? <LoaderCircle className="w-4 h-4 animate-spin" /> : editingMode && hasChanges ? <Save className="w-4 h-4" /> : null}
                {saving ? 'Saving...' : editingMode && hasChanges ? 'Save Changes' : editingMode ? 'Done' : 'Edit'}
              </button>
              {editingMode && hasChanges && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingMode(false);
                    setEditingValue({});
                  }}
                  disabled={saving}
                  className="astral-btn-ghost"
                  title="Discard war weight edits"
                >
                  <X className="w-4 h-4" /> Cancel
                </button>
              )}
            </>
          )}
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

      {loading ? (
        <div className="astral-card p-12 text-center text-astral-300/60">
          <LoaderCircle className="w-6 h-6 animate-spin mx-auto" />
          <p className="mt-3 text-sm">Loading war weights...</p>
        </div>
      ) : weights.length === 0 ? (
        <div className="astral-card p-12 text-center">
          <Shield className="w-8 h-8 mx-auto text-astral-300/40" />
          <p className="mt-3 text-astral-200">No war weight data yet.</p>
          <p className="mt-1 text-sm text-astral-300/50">The clan must be in a war to sync weights. Click "Sync War Weights" when a war is active.</p>
        </div>
      ) : (
        <div className="astral-card overflow-hidden">
          <div className="px-6 py-4 border-b border-astral-700/30">
            <div className="flex flex-wrap items-center gap-6 text-sm">
              <div className="flex items-center gap-2 text-astral-200">
                <Star className="w-4 h-4 text-gold-400" />
                <span className="font-bold text-white">Total War Weight:</span>
                <span className="ml-2 text-gold-400 font-mono">{totalWeight}</span>
              </div>
              <div className="flex items-center gap-2 text-astral-200">
                <Shield className="w-4 h-4 text-astral-400" />
                <span className="font-bold text-white">Members:</span>
                <span className="ml-2 text-astral-100">{weights.length}</span>
              </div>
              <div className="flex items-center gap-2 text-astral-200">
                <Clock3 className="w-4 h-4 text-astral-400" />
                <span className="text-astral-100">{formatDate(weights[0]?.updated_date ?? null)}</span>
              </div>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-space-700/40">
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium w-12">#</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Player Name</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Player Tag</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Town Hall</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">Value (editable)</th>
                  <th className="px-4 py-3 text-left text-astral-300/60 font-medium">War Weight</th>
                </tr>
              </thead>
              <tbody>
                {weights.map((w, idx) => {
                  const warWeight = w.value != null ? w.value * 5 : w.war_weight;
                  return (
                    <tr
                      key={w.id}
                      className="border-t border-astral-700/15 hover:bg-astral-700/10 transition-colors group"
                    >
                      <td className="px-4 py-3 text-astral-300/40 font-mono text-xs">{idx + 1}</td>
                      <td className="px-4 py-3 text-astral-100 font-medium">{w.player_name}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-astral-200">{w.player_tag}</span>
                          {w.player_tag && <CopyButton value={w.player_tag} />}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-astral-100">{w.town_hall ?? '—'}</td>
                      <td className="px-4 py-3">
                        <input
                          type="number"
                          min="0"
                          step="200"
                          readOnly={!editingMode}
                          aria-label={`Value for ${w.player_name}`}
                          value={editingValue[w.id] ?? String(w.value ?? '')}
                          onChange={(e) => setEditingValue({ ...editingValue, [w.id]: e.target.value })}
                          className={`astral-input w-24 text-xs ${!editingMode ? 'opacity-70 cursor-default' : ''}`}
                        />
                      </td>
                      <td className="px-4 py-3 text-astral-100 font-mono text-gold-300">
                        {warWeight ?? '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="px-6 py-3 bg-space-900/40 border-t border-astral-700/20 text-xs text-astral-300/50">
            Showing {weights.length} member(s) · Total: {totalWeight}
          </div>
        </div>
      )}
    </main>
  );
}
