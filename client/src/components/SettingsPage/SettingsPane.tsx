/**
 * SETTINGS, AS A TAB: an index with a search, and one page per subject. Every
 * setting has an address (`settingsNav`), so a search result, a door of the app
 * and a reload all lead to the same place, which lights up on arrival.
 *
 * Three widths, measured on the PANE and not on the window (it can be half of a
 * split): the index beside the page, the index as a strip on top of it, and on
 * the phone the index as a screen of its own with a way back.
 */
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bell, Bot, ChevronLeft, ChevronRight, Palette, PanelLeft, Search } from 'lucide-react';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SETTINGS_IT from '../../lib/i18n-settings-page-it';
import SETTINGS_EN from '../../lib/i18n-settings-page-en';
import { shortcut } from '../../lib/shortcutLabel';
import { registerFindFallback, useFindPaneId } from '../../state/findRegistry';
import { FOCUS_RING } from '../../ui/shell/pressable';
import { PageRowsContext } from '../Shared/rowLook';
import { AppearanceSettings } from './AppearanceSettings';
import { NotificationSettings } from './NotificationSettings';
import { SidebarSettings } from './SidebarSettings';
import { SETTINGS_SECTIONS, searchSettings, settingsPlaceFromHash, writeSettingsPlace, type SettingHit, type SettingsPlace, type SettingsSection } from './settingsNav';

addCatalogue('it', SETTINGS_IT);
addCatalogue('en', SETTINGS_EN);

const AgentSettings = lazy(async () => {
  const { AgentSettings: Body } = await import('./AgentSettings');
  return { default: Body };
});

const SECTION_ICON = { appearance: Palette, sidebar: PanelLeft, notifications: Bell, agents: Bot } as const;

/** How long the setting just reached stays lit: long enough to find it, gone before it is in the way. */
const LIT_MS = 2400;

/** The pages that sit side by side where there is room, and the width of the pane that is room enough for three. */
const NEIGHBORS: readonly (readonly SettingsSection[])[] = [['appearance', 'sidebar', 'notifications'], ['agents']];
const ROOMY_PX = 2400;

export function SettingsPane() {
  const tr = useT();
  const { isMobile } = useMobile();
  const root = useRef<HTMLDivElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  // null = the index alone, which only the phone draws.
  const [place, setPlace] = useState<SettingsPlace | null>(() => settingsPlaceFromHash(window.location.hash));
  const [lit, setLit] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  // Counts the arrivals, so asking twice for the same setting lights it twice.
  const [arrival, setArrival] = useState(0);
  const section: SettingsSection | null = place?.section ?? (isMobile ? null : 'appearance');
  const hits = useMemo(() => searchSettings(query, tr), [query, tr]);

  const go = useCallback((next: SettingsPlace | null) => {
    setPlace(next);
    setQuery('');
    setArrival((n) => n + 1);
    if (next) writeSettingsPlace(next.section, next.setting);
  }, []);

  useEffect(() => {
    // The hash belongs to whichever page wrote it last: another page's is not a request to leave this one.
    const onHash = () => {
      const next = settingsPlaceFromHash(window.location.hash);
      if (next) { setPlace(next); setArrival((n) => n + 1); }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const setting = place?.setting ?? null;
  useEffect(() => {
    if (!setting) { setLit(null); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The row can arrive after the page (a lazy section, an answer from the
    // server): wait for it instead of missing it.
    const reach = (): boolean => {
      const row = root.current?.querySelector<HTMLElement>(`[data-setting="${CSS.escape(setting)}"]`);
      if (!row) return false;
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      row.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
      setLit(setting);
      timer = setTimeout(() => setLit(null), LIT_MS);
      return true;
    };
    if (reach()) return () => clearTimeout(timer);
    const watch = new MutationObserver(() => { if (reach()) watch.disconnect(); });
    if (root.current) watch.observe(root.current, { childList: true, subtree: true });
    return () => { watch.disconnect(); clearTimeout(timer); };
  }, [setting, arrival]);

  const indexOnly = isMobile && !section;
  // Room for three pages at a reading width: the neighbors sit side by side instead of leaving the screen empty.
  const [roomy, setRoomy] = useState(false);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => setRoomy(el.clientWidth >= ROOMY_PX);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [indexOnly]);

  // ⌘F belongs to the app's own finder: a page with a search of its own only says where the cursor goes.
  const findPaneId = useFindPaneId();
  useEffect(() => {
    if (!findPaneId) return;
    return registerFindFallback(findPaneId, () => { searchField.current?.focus(); searchField.current?.select(); });
  }, [findPaneId]);

  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!hits.length) return;
      e.preventDefault();
      setCursor((c) => (c + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length);
    } else if (e.key === 'Enter' && hits[cursor]) {
      e.preventDefault();
      go({ section: hits[cursor].section, setting: hits[cursor].id });
    } else if (e.key === 'Escape' && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
    }
  };

  const search = (
    <label className="flex h-8.5 items-center gap-2 rounded-lg border border-app-border bg-app-inset px-2.5 text-app-text-secondary focus-within:ring-2 focus-within:ring-primary/60 coarse:h-11">
      <Search size={14} aria-hidden="true" className="flex-none" />
      <input
        ref={searchField} type="search" value={query} data-testid="settings-search"
        role="combobox" aria-expanded={!!query.trim()} aria-controls="settings-search-results" aria-autocomplete="list"
        aria-activedescendant={query.trim() && hits[cursor] ? `settings-hit-${hits[cursor].id}` : undefined}
        aria-label={tr('settingsPage.search')} placeholder={tr('settingsPage.search')}
        onChange={(e) => { setQuery(e.target.value); setCursor(0); }} onKeyDown={onSearchKey}
        className="min-w-0 flex-1 bg-transparent text-prose text-app-text outline-none placeholder:text-app-text-placeholder coarse:text-title [&::-webkit-search-cancel-button]:hidden"
      />
      {!isMobile && !query && <kbd className="kbd" aria-hidden="true">{shortcut('F')}</kbd>}
    </label>
  );
  const results = query.trim() ? <SearchResults query={query} hits={hits} cursor={cursor} onPick={(h) => go({ section: h.section, setting: h.id })} /> : null;

  if (indexOnly) {
    return (
      <div ref={root} data-testid="settings-pane" data-place="index" className="h-full overflow-y-auto bg-surface px-4 pb-10 pt-4">
        <h1 className="mb-3 text-title font-semibold text-app-text">{tr('settingsPage.title')}</h1>
        {search}
        {results ?? (
          <nav aria-label={tr('settingsPage.index')} className="mt-3 divide-y divide-app-border border-y border-app-border">
            {SETTINGS_SECTIONS.map((s) => {
              const Icon = SECTION_ICON[s];
              return (
                <button key={s} type="button" data-testid={`settings-nav-${s}`} onClick={() => go({ section: s, setting: null })} className={`flex min-h-14 w-full items-center gap-3 px-0.5 text-left ${FOCUS_RING}`}>
                  <Icon size={18} aria-hidden="true" className="flex-none text-app-text-secondary" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-body-lg text-app-text">{tr(`settingsPage.section.${s}`)}</span>
                    <span className="block text-compact text-app-text-secondary">{tr(`settingsPage.sectionHint.${s}`)}</span>
                  </span>
                  <ChevronRight size={16} aria-hidden="true" className="flex-none text-app-text-muted" />
                </button>
              );
            })}
          </nav>
        )}
      </div>
    );
  }

  const current = section ?? 'appearance';
  const shown = roomy ? NEIGHBORS.find((group) => group.includes(current)) ?? [current] : [current];
  return (
    <div ref={root} tabIndex={-1} data-testid="settings-pane" data-place={current} className="@container h-full overflow-hidden bg-surface outline-none">
      <div className="flex h-full min-h-0 flex-col @min-[56rem]:flex-row">
        {!isMobile && (
          <div className="flex-none px-5 pt-3 @min-[56rem]:w-58 @min-[56rem]:overflow-y-auto @min-[56rem]:border-r @min-[56rem]:border-app-border @min-[56rem]:px-2 @min-[56rem]:pb-3">
            {search}
            {results ?? (
              <nav aria-label={tr('settingsPage.index')} className="mt-2.5 flex gap-1 @min-[56rem]:flex-col @min-[56rem]:gap-0.5">
                {SETTINGS_SECTIONS.map((s) => {
                  const Icon = SECTION_ICON[s];
                  const on = s === current;
                  return (
                    <button
                      key={s} type="button" data-testid={`settings-nav-${s}`} aria-current={on ? 'page' : undefined} onClick={() => go({ section: s, setting: null })}
                      className={`flex min-h-8.5 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-lg px-2.5 py-1.5 text-compact transition-colors @min-[56rem]:flex-none @min-[56rem]:flex-row @min-[56rem]:justify-start @min-[56rem]:gap-2.5 @min-[56rem]:py-0 @min-[56rem]:text-prose ${FOCUS_RING} ${on ? 'bg-app-hover font-medium text-app-text' : 'text-app-text hover:bg-app-hover'}`}
                    >
                      <Icon size={15} aria-hidden="true" className="flex-none text-app-text-secondary" />
                      <span className="max-w-full truncate">{tr(`settingsPage.section.${s}`)}</span>
                    </button>
                  );
                })}
              </nav>
            )}
          </div>
        )}
        <div data-testid="settings-body" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className={shown.length > 1 ? 'grid min-h-full auto-cols-fr grid-flow-col divide-x divide-app-border' : 'mx-auto w-full max-w-250'}>
            {shown.map((s) => (
              <section key={s} aria-label={tr(`settingsPage.section.${s}`)} data-testid={`settings-section-${s}`} className="@container mx-auto w-full min-w-0 px-4 pb-16 pt-4 md:px-5 @min-[56rem]:px-8 @min-[56rem]:pt-5.5">
                <div className="mb-4 flex items-center gap-1">
                  {isMobile && (
                    <button type="button" data-testid="settings-back" aria-label={tr('settingsPage.back')} onClick={() => go(null)} className={`-ml-3 flex h-11 w-11 items-center justify-center rounded-lg text-app-text ${FOCUS_RING}`}>
                      <ChevronLeft size={20} aria-hidden="true" />
                    </button>
                  )}
                  <h1 className="text-title font-semibold text-app-text">{tr(`settingsPage.section.${s}`)}</h1>
                </div>
                <PageRowsContext.Provider value={{ lit }}>
                  <div className="flex flex-col gap-7">
                    {s === 'appearance' && <AppearanceSettings />}
                    {s === 'sidebar' && <SidebarSettings />}
                    {s === 'notifications' && <NotificationSettings />}
                    {s === 'agents' && <Suspense fallback={<div className="h-96" />}><AgentSettings /></Suspense>}
                  </div>
                </PageRowsContext.Provider>
              </section>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function SearchResults({ query, hits, cursor, onPick }: { query: string; hits: SettingHit[]; cursor: number; onPick: (hit: SettingHit) => void }) {
  const tr = useT();
  if (hits.length === 0) {
    return (
      <div id="settings-search-results" role="status" data-testid="settings-search-none" className="px-2.5 py-3 text-compact text-app-text-secondary">
        <b className="font-medium text-app-text">{tr('settingsPage.search.none', { q: query.trim() })}</b>
        <p className="mt-1">{tr('settingsPage.search.noneHint')}</p>
      </div>
    );
  }
  return (
    <div id="settings-search-results" role="listbox" aria-label={tr('settingsPage.search.results')} className="mt-2.5 flex flex-col gap-0.5">
      {hits.map((h, i) => {
        const Icon = SECTION_ICON[h.section];
        const where = tr(`settingsPage.section.${h.section}`);
        return (
          <div
            key={h.id} id={`settings-hit-${h.id}`} role="option" aria-selected={i === cursor} data-testid={`settings-hit-${h.id}`} onClick={() => onPick(h)}
            className={`flex min-h-11.5 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 ${i === cursor ? 'bg-app-hover' : 'hover:bg-app-hover'}`}
          >
            <Icon size={15} aria-hidden="true" className="flex-none text-app-text-secondary" />
            <span className="min-w-0">
              <span className="block truncate text-prose text-app-text">{tr(`settingsPage.item.${h.id}`)}</span>
              <span className="block truncate text-mini text-app-text-secondary">{h.word ? tr('settingsPage.search.word', { section: where, word: h.word }) : where}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}
