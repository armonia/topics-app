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
import { Bell, Bot, ChevronLeft, ChevronRight, LifeBuoy, MonitorSmartphone, Palette, PanelLeft, Plug, Search, ShieldCheck, Undo2, User } from 'lucide-react';
import { useLayoutMobile, useMobile } from '../../hooks/useMobile';
import { usePhoneSettingsPlace } from '../../state/phoneSettingsPlace';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SETTINGS_IT from '../../lib/i18n-settings-page-it';
import SETTINGS_EN from '../../lib/i18n-settings-page-en';
import VALUES_IT from '../../lib/i18n-settings-values-it';
import VALUES_EN from '../../lib/i18n-settings-values-en';
import { shortcut } from '../../lib/shortcutLabel';
import { registerFindFallback, useFindPaneId } from '../../state/findRegistry';
import { useHubEverRead } from '../../state/hubLive';
import { usePendingMachineRequests } from '../../hooks/usePendingMachineRequests';
import { NotificationBadge } from '../Shared/NotificationBadge';
import { PageRowsContext } from '../Shared/rowLook';
import { AppearanceSettings } from './AppearanceSettings';
import { NotificationSettings } from './NotificationSettings';
import { nodeRequestsLabel } from '../Sidebar/formLevelTails';
import { SidebarSettings } from './SidebarSettings';
import { CHANGED_PAGE, SETTINGS_SECTIONS, writeSettingsPlace, type SettingsPageId, type SettingsSection, SETTINGS, searchSettings, settingsPlaceFromHash, type SettingHit, type SettingsPlace } from './settingsIndex';
import { ChangedSettings } from './values/ChangedSettings';
import { SettingsValuesContext } from './values/context';
import { useImport } from './values/importState';
import { changedValues } from './values/registry';
import { useSettingsValues } from './values/useSettingsValues';
import { PressArea, SearchInput } from '../../ui/primitives/Bare';

addCatalogue('it', SETTINGS_IT);
addCatalogue('en', SETTINGS_EN);
addCatalogue('it', VALUES_IT);
addCatalogue('en', VALUES_EN);

// Read when they are opened: each brings the bodies of a whole subject.
const AgentSettings = lazy(async () => {
  const { AgentSettings: Body } = await import('./AgentSettings');
  return { default: Body };
});
const ConnectionSettings = lazy(async () => {
  const { ConnectionSettings: Body } = await import('./ConnectionSettings');
  return { default: Body };
});
const DeviceSettings = lazy(async () => {
  const { DeviceSettings: Body } = await import('./DeviceSettings');
  return { default: Body };
});
const PeopleSettings = lazy(async () => {
  const { PeopleSettings: Body } = await import('./PeopleSettings');
  return { default: Body };
});
const SystemSettings = lazy(async () => {
  const { SystemSettings: Body } = await import('./SystemSettings');
  return { default: Body };
});
const HelpSettings = lazy(async () => {
  const { HelpSettings: Body } = await import('./HelpSettings');
  return { default: Body };
});

const BODY = {
  appearance: AppearanceSettings, sidebar: SidebarSettings, notifications: NotificationSettings, agents: AgentSettings,
  connections: ConnectionSettings, devices: DeviceSettings, people: PeopleSettings, system: SystemSettings, help: HelpSettings,
  changed: ChangedSettings,
} as const;

const SECTION_ICON = { appearance: Palette, sidebar: PanelLeft, notifications: Bell, agents: Bot, connections: Plug, devices: MonitorSmartphone, people: User, system: ShieldCheck, help: LifeBuoy } as const;

/** How long the setting just reached stays lit: long enough to find it, gone before it is in the way. */
const LIT_MS = 2400;

/** The pages that sit side by side where there is room, and the width of the pane that is room enough for three. */
const NEIGHBORS: readonly (readonly SettingsPageId[])[] = [['appearance', 'sidebar', 'notifications'], ['agents'], ['connections', 'devices', 'people'], ['system', 'help']];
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
  const section: SettingsPageId | null = place?.section ?? (isMobile ? null : 'appearance');
  const read = useSettingsValues();
  // How many choices differ from the first values, in all and section by section.
  const changed = changedValues(read.values).map(({ entry }) => SETTINGS.find((s) => s.id === entry.setting)!.section);
  const changedIn = (s: SettingsSection) => changed.filter((of) => of === s).length;
  const changedWords = (n: number) => tr(n === 1 ? 'settingsPage.changedOne' : 'settingsPage.changed', { n });
  // An import or its undo writes behind the pages already on screen: those read again.
  const imported = useImport((s) => s.revision);
  // Processes reads the usage hub: without it the page has no such row.
  const hub = useHubEverRead();
  const hits = useMemo(() => searchSettings(query, tr, hub ? [] : ['processes']), [query, tr, hub]);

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
    if (!setting) return;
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

  // One title on a phone, the shell's: it says the section, and its arrow comes back here.
  const shellTitle = useLayoutMobile();
  const titled = shellTitle && section ? tr(`settingsPage.section.${section}`) : null;
  useEffect(() => {
    usePhoneSettingsPlace.setState({ place: titled ? { title: titled, back: () => go(null) } : null });
    return () => usePhoneSettingsPlace.setState({ place: null });
  }, [titled, go]);

  const asking = usePendingMachineRequests(arrival);
  /** What waits behind a page, said in the index. */
  const waiting = (s: SettingsSection) => s === 'devices' && asking > 0 && (
    <NotificationBadge count={asking} testId="settings-nav-devices-requests" ariaLabel={nodeRequestsLabel(asking, tr)} title={nodeRequestsLabel(asking, tr)} className="flex-none" />
  );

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

  const pick = (hit: SettingHit) => go({ section: hit.section, setting: hit.id });
  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!hits.length) return;
      e.preventDefault();
      setCursor((c) => (c + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length);
    } else if (e.key === 'Enter' && hits[cursor]) {
      e.preventDefault();
      pick(hits[cursor]);
    } else if (e.key === 'Escape' && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
    }
  };

  const search = (
    <label className="focus-box flex h-8.5 items-center gap-2 rounded-lg border border-app-border bg-app-inset px-2.5 text-app-text-secondary coarse:h-11">
      <Search size={14} aria-hidden="true" className="flex-none" />
      <SearchInput
        ref={searchField} value={query} data-testid="settings-search"
        aria-expanded={!!query.trim()} aria-controls="settings-search-results"
        aria-activedescendant={query.trim() && hits[cursor] ? `settings-hit-${hits[cursor].id}` : undefined}
        aria-label={tr('settingsPage.search')} placeholder={tr('settingsPage.search')}
        onChange={(e) => { setQuery(e.target.value); setCursor(0); }} onKeyDown={onSearchKey}
      />
      {!isMobile && !query && <kbd className="kbd" aria-hidden="true">{shortcut('F')}</kbd>}
    </label>
  );
  const results = query.trim() ? <SearchResults query={query} hits={hits} cursor={cursor} onPick={pick} /> : null;

  if (indexOnly) {
    return (
      <div ref={root} data-testid="settings-pane" data-place="index" className="under-chrome under-chrome-scroll min-h-0 flex-1 overflow-y-auto bg-surface px-4 pb-10 pt-4">
        <h1 className={shellTitle ? 'sr-only' : 'mb-3 text-title font-semibold text-app-text'}>{tr('settingsPage.title')}</h1>
        {search}
        {results ?? (
          <nav aria-label={tr('settingsPage.index')} className="mt-3 divide-y divide-app-border border-y border-app-border">
            {SETTINGS_SECTIONS.map((s) => {
              const Icon = SECTION_ICON[s];
              return (
                <PressArea key={s} data-testid={`settings-nav-${s}`} onClick={() => go({ section: s, setting: null })} className={`flex min-h-14 w-full items-center gap-3 px-0.5 text-left`}>
                  <Icon size={18} aria-hidden="true" className="flex-none text-app-text-secondary" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-body-lg text-app-text">{tr(`settingsPage.section.${s}`)}</span>
                    <span className="block text-compact text-app-text-secondary">{tr(`settingsPage.sectionHint.${s}`)}</span>
                  </span>
                  {changedIn(s) > 0 && <span data-testid={`settings-nav-${s}-changed`} className="flex-none text-mini text-app-text-secondary">{changedWords(changedIn(s))}</span>}
                  {waiting(s)}
                  <ChevronRight size={16} aria-hidden="true" className="flex-none text-app-text-muted" />
                </PressArea>
              );
            })}
            {changed.length > 0 && (
              <PressArea data-testid={`settings-nav-${CHANGED_PAGE}`} onClick={() => go({ section: CHANGED_PAGE, setting: null })} className="flex min-h-14 w-full items-center gap-3 px-0.5 text-left">
                <Undo2 size={18} aria-hidden="true" className="flex-none text-app-text-secondary" />
                <span className="min-w-0 flex-1">
                  <span className="block text-body-lg text-app-text">{tr(`settingsPage.section.${CHANGED_PAGE}`)}</span>
                  <span className="block text-compact text-app-text-secondary">{tr(`settingsPage.sectionHint.${CHANGED_PAGE}`)}</span>
                </span>
                <span data-testid="settings-nav-changed-count" className="flex-none text-compact tabular-nums text-app-text-secondary">{changed.length}</span>
                <ChevronRight size={16} aria-hidden="true" className="flex-none text-app-text-muted" />
              </PressArea>
            )}
          </nav>
        )}
      </div>
    );
  }

  const current: SettingsPageId = section ?? 'appearance';
  const shown = roomy ? NEIGHBORS.find((group) => group.includes(current)) ?? [current] : [current];
  return (
    <div ref={root} tabIndex={-1} data-testid="settings-pane" data-place={current} className="under-chrome @container min-h-0 flex-1 overflow-hidden bg-surface outline-none">
      <div className="flex h-full min-h-0 flex-col @4xl:flex-row">
        {!isMobile && (
          <div className="flex-none border-b border-app-border px-5 pb-2 pt-[calc(var(--chat-gutter)+0.75rem)] @4xl:w-58 @4xl:border-b-0 @4xl:overflow-y-auto @4xl:border-r @4xl:border-app-border @4xl:px-2 @4xl:pb-3">
            {search}
            {results ?? (
              <nav aria-label={tr('settingsPage.index')} className="mt-2.5 flex flex-wrap gap-1 @4xl:flex-col @4xl:flex-nowrap @4xl:gap-0.5">
                {SETTINGS_SECTIONS.map((s) => {
                  const Icon = SECTION_ICON[s];
                  const on = s === current;
                  return (
                    <PressArea
                      key={s} data-testid={`settings-nav-${s}`} aria-current={on ? 'page' : undefined} onClick={() => go({ section: s, setting: null })}
                      className={`flex min-h-8.5 min-w-0 items-center gap-2 rounded-lg px-2.5 text-compact transition-colors coarse:min-h-11 @4xl:gap-2.5 @4xl:text-prose ${on ? 'bg-app-hover font-medium text-app-text' : 'text-app-text hover:bg-app-hover'}`}
                    >
                      <Icon size={15} aria-hidden="true" className="flex-none text-app-text-secondary" />
                      <span className="truncate">{tr(`settingsPage.section.${s}`)}</span>
                      {changedIn(s) > 0 && <span data-testid={`settings-nav-${s}-changed`} className="ml-auto flex-none whitespace-nowrap text-mini font-normal text-app-text-secondary">{changedWords(changedIn(s))}</span>}
                      {waiting(s)}
                    </PressArea>
                  );
                })}
                {changed.length > 0 && (
                  <PressArea
                    data-testid={`settings-nav-${CHANGED_PAGE}`} aria-current={current === CHANGED_PAGE ? 'page' : undefined} onClick={() => go({ section: CHANGED_PAGE, setting: null })}
                    className={`flex min-h-8.5 min-w-0 items-center gap-2 rounded-lg px-2.5 text-compact transition-colors coarse:min-h-11 @4xl:gap-2.5 @4xl:text-prose ${current === CHANGED_PAGE ? 'bg-app-hover font-medium text-app-text' : 'text-app-text hover:bg-app-hover'}`}
                  >
                    <Undo2 size={15} aria-hidden="true" className="flex-none text-app-text-secondary" />
                    <span className="truncate">{tr(`settingsPage.section.${CHANGED_PAGE}`)}</span>
                    <span data-testid="settings-nav-changed-count" className="ml-auto flex-none text-mini font-normal tabular-nums text-app-text-secondary">{changed.length}</span>
                  </PressArea>
                )}
              </nav>
            )}
          </div>
        )}
        <div data-testid="settings-body" className={`under-chrome-scroll min-h-0 min-w-0 flex-1 overflow-y-auto ${isMobile ? '' : '@max-4xl:chat-gutter-none'}`}>
          <div className={shown.length > 1 ? 'grid min-h-full auto-cols-fr grid-flow-col divide-x divide-app-border' : 'mx-auto w-full max-w-250'}>
            {shown.map((s) => {
              const Body = BODY[s];
              return (
              <section key={s === 'help' ? s : `${s}-${imported}`} aria-label={tr(`settingsPage.section.${s}`)} data-testid={`settings-section-${s}`} className="@container mx-auto w-full min-w-0 px-4 pb-16 pt-4 md:px-5 @4xl:px-8 @4xl:pt-5.5">
                <div className={shellTitle ? 'contents' : 'mb-4 flex items-center gap-1'}>
                  {isMobile && !shellTitle && (
                    <PressArea data-testid="settings-back" aria-label={tr('settingsPage.back')} onClick={() => go(null)} className={`-ml-3 flex h-11 w-11 items-center justify-center rounded-lg text-app-text`}>
                      <ChevronLeft size={20} aria-hidden="true" />
                    </PressArea>
                  )}
                  <h1 className={shellTitle ? 'sr-only' : 'text-title font-semibold text-app-text'}>{tr(`settingsPage.section.${s}`)}</h1>
                </div>
                <SettingsValuesContext.Provider value={read}>
                  <PageRowsContext.Provider value={{ lit: setting ? lit : null }}>
                    <div className="flex flex-col gap-7">
                      <Suspense fallback={<div className="h-96" />}><Body /></Suspense>
                    </div>
                  </PageRowsContext.Provider>
                </SettingsValuesContext.Provider>
              </section>
              );
            })}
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
