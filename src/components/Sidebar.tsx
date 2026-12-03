import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Database,
  Flag,
  ListChecks,
  Search,
  Users,
  Shield,
  Swords,
  X,
  Settings,
} from 'lucide-react';
import type { PageKey, TrackedClan, ClanPage } from '@/types';
import { clanPageKey } from '@/types';
import { supabase } from '@/supabaseClient';
import { commitIfChanged, useLiveRefresh } from '@/hooks/useLiveRefresh';

interface SidebarItem {
  key: PageKey | string;
  label: string;
  icon: typeof Shield;
}

interface SidebarSection {
  title: string;
  items: SidebarItem[];
}

interface ClanSection {
  title: string;
  clanTag: string;
  items: {
    key: string;
    label: string;
    page: 'home' | 'war-weights' | 'strike-board' | 'strike-manager';
  }[];
}

function normalizeTrackedClan(value: unknown): TrackedClan | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const clanTag = typeof row.clan_tag === 'string'
    ? row.clan_tag.trim()
    : typeof row.clanTag === 'string'
      ? row.clanTag.trim()
      : '';
  const clanName = typeof row.clan_name === 'string'
    ? row.clan_name.trim()
    : typeof row.clanName === 'string'
      ? row.clanName.trim()
      : '';

  if (!clanTag || !clanName) return null;
  return { clan_tag: clanTag, clan_name: clanName };
}

export const SIDEBAR_SECTIONS: SidebarSection[] = [
  { title: 'Players', items: [{ key: 'playersearch', label: 'Player Search', icon: Search }] },
  { title: 'CWL', items: [
    { key: 'clans', label: 'Dashboard', icon: Flag },
    { key: 'entries', label: 'Entries', icon: ListChecks },
    { key: 'cwlroster', label: 'Roster', icon: Users },
  ] },
  { title: 'Fillers', items: [{ key: 'accounts', label: 'Accounts', icon: Database }] },
  { title: 'Wars', items: [{ key: 'wars', label: 'Wars', icon: Swords }] },
];

interface SidebarProps {
  open: boolean;
  activePage: PageKey | ClanPage;
  onNavigate: (page: PageKey | ClanPage) => void;
  onInitialNavigate: (page: PageKey | ClanPage) => void;
  onClose: () => void;
  onReady?: () => void;
}

export default function Sidebar({ open, activePage, onNavigate, onInitialNavigate, onClose, onReady }: SidebarProps) {
  const [trackedClans, setTrackedClans] = useState<TrackedClan[]>([]);
  const [loading, setLoading] = useState(true);
  const [clansError, setClansError] = useState<string | null>(null);
  const [clanPageAccess, setClanPageAccess] = useState<Record<string, boolean | Record<string, boolean>>>({});
  const [globalPageAccess, setGlobalPageAccess] = useState<Record<string, boolean>>({
    cwl: true,
    fillers: true,
    wars: true,
    clan_management: false,
    audit_log: false,
  });
  const [accessLoaded, setAccessLoaded] = useState(false);
  const initialNavigationSet = useRef(false);

  const isClanPageActive = (page: PageKey | ClanPage): page is ClanPage => {
    return (page as ClanPage).type === 'clan';
  };

  const activeClanPage = isClanPageActive(activePage) ? activePage : null;
  const sidebarSigRef = useRef<string | null>(null);

  const loadClans = useCallback(async (silent = false): Promise<boolean> => {
    if (!supabase) {
      if (!silent) setLoading(false);
      return false;
    }
    const client = supabase;
    const globalKeys = ['cwl', 'fillers', 'wars', 'clan_management', 'audit_log'];
    const globalAccess = await Promise.all(globalKeys.map(async (pageKey) => {
      const result = await client.rpc('can_access_clan_page', { requested_clan_tag: '*', requested_page_key: pageKey });
      return [pageKey, result.error ? true : result.data !== false] as const;
    }));
    const nextGlobalMap = Object.fromEntries(globalAccess);

    try {
      // Try the API route first (works under vercel dev / deployed)
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      const response = await fetch('/api/tracked-clans', {
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (response.ok) {
        const body = (await response.json()) as {
          ok?: boolean;
          clans?: unknown;
          error?: string;
        };
        if (body.ok) {
          const clans = Array.isArray(body.clans)
            ? body.clans.map(normalizeTrackedClan).filter((clan): clan is TrackedClan => clan !== null)
            : [];
          const accessEntries = await Promise.all(clans.map(async (clan) => {
            const keys = ['clan_home', 'war_weights', 'strike_board', 'strike_manager'] as const;
            const results = await Promise.all(
              keys.map(async (k) => {
                const res = await client.rpc('can_access_clan_page', {
                  requested_clan_tag: clan.clan_tag,
                  requested_page_key: k,
                });
                return [k, res.error ? true : res.data !== false] as const;
              })
            );
            return [clan.clan_tag, Object.fromEntries(results)] as const;
          }));
          const nextClanAccess = Object.fromEntries(accessEntries);

          const changed = commitIfChanged(
            sidebarSigRef,
            { clans, clanAccess: nextClanAccess, globalAccess: nextGlobalMap },
            (payload) => {
              setTrackedClans(payload.clans);
              setClanPageAccess(payload.clanAccess);
              setGlobalPageAccess(payload.globalAccess);
            }
          );
          setClansError(null);

          if (!initialNavigationSet.current) {
            const firstClanEntry = clans.find((clan) => {
              const map = accessEntries.find(([tag]) => tag === clan.clan_tag)?.[1];
              return map && (map.clan_home || map.war_weights || map.strike_board || map.strike_manager);
            });
            const firstClanMap = firstClanEntry
              ? accessEntries.find(([tag]) => tag === firstClanEntry.clan_tag)?.[1]
              : null;
            const firstClanSubPage = firstClanMap?.clan_home
              ? 'home'
              : firstClanMap?.war_weights
                ? 'war-weights'
                : firstClanMap?.strike_board
                  ? 'strike-board'
                  : 'strike-manager';
            const firstPage: PageKey | ClanPage | null =
              globalAccess.find(([key, allowed]) => key === 'cwl' && allowed) ? 'clans'
                : globalAccess.find(([key, allowed]) => key === 'fillers' && allowed) ? 'accounts'
                  : globalAccess.find(([key, allowed]) => key === 'wars' && allowed) ? 'wars'
                    : firstClanEntry ? clanPageKey(firstClanEntry.clan_tag, firstClanEntry.clan_name, firstClanSubPage)
                      : globalAccess.find(([key, allowed]) => (key === 'clan_management' || key === 'audit_log') && allowed) ? 'developer'
                        : null;
            if (firstPage) {
              initialNavigationSet.current = true;
              onInitialNavigate(firstPage);
            }
          }
          return changed;
        }
        if (!silent && !body.ok) setClansError(body.error || 'Failed to load clans.');
      } else if (!silent) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setClansError(body.error || `HTTP ${response.status}`);
      }
    } catch {
      // Fall back to direct Supabase read
      try {
        const { data } = await supabase.from('family_clans').select('clan_tag, clan_name').order('clan_name');
        const fallbackClans = (data ?? [])
          .map(normalizeTrackedClan)
          .filter((clan): clan is TrackedClan => clan !== null);
        return commitIfChanged(
          sidebarSigRef,
          { clans: fallbackClans, globalAccess: nextGlobalMap },
          (payload) => {
            setTrackedClans(payload.clans);
            setGlobalPageAccess(payload.globalAccess);
          }
        );
      } catch {
        // Ignore
      }
    } finally {
      if (!silent) {
        setLoading(false);
        setAccessLoaded(true);
      }
    }
    return false;
  }, [onInitialNavigate]);

  useEffect(() => {
    void loadClans(false);
  }, [loadClans]);

  useLiveRefresh({
    onRefresh: () => loadClans(true),
    tables: ['family_clans', 'page_permissions', 'allowed_user_ids'],
    intervalMs: 60_000,
    enabled: accessLoaded,
    publishGlobal: false,
  });

  useEffect(() => {
    if (accessLoaded) {
      onReady?.();
    }
  }, [accessLoaded, onReady]);

  const buildClanSections = (): ClanSection[] => {
    return trackedClans.map((clan) => {
      const access = clanPageAccess[clan.clan_tag] as unknown as
        | { clan_home?: boolean; war_weights?: boolean; strike_board?: boolean; strike_manager?: boolean }
        | boolean
        | undefined;
      const can = (key: 'clan_home' | 'war_weights' | 'strike_board' | 'strike_manager'): boolean => {
        if (typeof access === 'boolean') return access;
        if (access && typeof access === 'object') return access[key] !== false;
        return true;
      };
      return {
        title: clan.clan_name,
        clanTag: clan.clan_tag,
        items: [
          ...(can('clan_home') ? [{ key: `clan-home:${clan.clan_tag}`, label: 'Home', page: 'home' as const }] : []),
          ...(can('war_weights') ? [{ key: `clan-weights:${clan.clan_tag}`, label: 'War Weights', page: 'war-weights' as const }] : []),
          ...(can('strike_board') ? [{ key: `clan-strike-board:${clan.clan_tag}`, label: 'Strike Board', page: 'strike-board' as const }] : []),
          ...(can('strike_manager') ? [{ key: `clan-strike-manager:${clan.clan_tag}`, label: 'Strike Manager', page: 'strike-manager' as const }] : []),
        ],
      };
    });
  };

  const clanSections = buildClanSections();

  return (
    <>
      {open && (
        <div
          className="fixed inset-0 z-30 bg-space-950/60 backdrop-blur-sm lg:hidden"
          onClick={onClose}
          aria-hidden="true"
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-64 transform flex flex-col h-full border-r border-astral-700/20 bg-space-900/95 backdrop-blur-md transition-transform duration-200 ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
        aria-label="Site navigation"
        aria-hidden={!open}
      >
        <div className="flex items-center justify-between px-4 py-5 border-b border-astral-700/20">
          <p className="font-display text-sm font-bold gold-text tracking-wide">NAVIGATION</p>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-astral-300/60 hover:text-white hover:bg-astral-700/30 transition"
            title="Close menu"
            aria-label="Close menu"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <nav className="p-3 space-y-5 overflow-y-auto min-h-0 flex-1">
          {SIDEBAR_SECTIONS.filter((section) => globalPageAccess[section.title.toLowerCase()] !== false).map((section) => (
            <div key={section.title}>
              <p className="px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-widest text-astral-300/40">
                {section.title}
              </p>
              <div className="space-y-1">
                {section.items.map((item) => {
                  const Icon = item.icon;
                  const active = activePage === item.key;
                  return (
                    <button
                      key={item.key}
                      onClick={() => onNavigate(item.key as PageKey)}
                      className={`flex items-center gap-3 w-full px-3 py-2.5 rounded-xl text-sm font-medium transition ${
                        active
                          ? 'bg-gold-500/15 text-gold-300 border border-gold-400/30'
                          : 'text-astral-200 border border-transparent hover:bg-astral-700/20 hover:text-white'
                      }`}
                      aria-current={active ? 'page' : undefined}
                    >
                      <Icon className="w-4 h-4" />
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Dynamic clan sections */}
          {accessLoaded && !loading && trackedClans.length > 0 && (
            <>
              <p className="px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-widest text-astral-300/40">
                Clans
              </p>
              <div className="space-y-1">
                {clanSections.filter((section) => section.items.length > 0).map((section) => {
                  return (
                    <div key={section.clanTag} className="mb-1">
                      <div className="flex items-center gap-3 w-full px-3 py-2.5 rounded-xl text-sm font-medium transition border bg-space-800/40 border-astral-700/30">
                        <Shield className="w-4 h-4 text-astral-400" />
                        <span className="text-astral-200 truncate">{section.title}</span>
                      </div>
                      <div className="space-y-0.5 ml-4">
                        {section.items.map((item) => {
                          const active = activeClanPage?.clanTag === section.clanTag && activeClanPage.page === item.page;
                          const page: ClanPage = clanPageKey(section.clanTag, section.title, item.page);
                          return (
                            <button
                              key={item.key}
                              onClick={() => onNavigate(page)}
                              className={`flex items-center gap-2 w-full px-4 py-2 rounded-lg text-xs font-medium transition ${
                                active
                                  ? 'bg-gold-500/15 text-gold-300'
                                  : 'text-astral-300/60 hover:text-white hover:bg-astral-700/20'
                              }`}
                            >
                              <span className={`w-1.5 h-1.5 rounded-full ${active ? 'bg-gold-400' : 'bg-transparent'}`} />
                              {item.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {loading && (
            <div className="px-3 py-2 text-xs text-astral-300/40">Loading clans...</div>
          )}
          {clansError && (
            <div className="px-3 py-2 text-xs text-rose-300/70">
              {clansError}
            </div>
          )}
        </nav>

        {/* Management section */}
        {accessLoaded && (globalPageAccess.clan_management || globalPageAccess.audit_log) && (
          <div className="px-3 pb-4 border-t border-astral-700/30 mt-auto">
            <button
              onClick={() => onNavigate('developer')}
              className="flex items-center gap-3 w-full px-3 py-2.5 rounded-xl text-sm font-medium text-astral-300/60 hover:text-white hover:bg-astral-700/20 transition"
            >
              <Settings className="w-4 h-4" />
              <span>{globalPageAccess.clan_management ? 'Clan Management' : 'Audit Log'}</span>
            </button>
          </div>
        )}
      </aside>
    </>
  );
}
