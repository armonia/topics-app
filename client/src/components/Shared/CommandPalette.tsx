import { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore, useDeferredValue } from 'react';
import {
  Search, Moon, Sun, Monitor, File, TerminalSquare, RotateCcw, Grid2x2, Link2, MonitorCog, Gauge, Workflow, BarChart3, Blocks, Bot, Layers, ScrollText, HardDrive}  from 'lucide-react';
import { useHubEverRead } from '../../state/hubLive';
import { openUserMenu } from '../../lib/openUserMenu';
import { openSystemPlace } from '../System/systemNav';
import { openProcessesLog } from '../../state/processesLog';
import { EmptyState } from './EmptyState';
import { DoorSheet, DoorSheetHeader } from './DoorSheet';
import { TextField } from '../../ui/primitives/Field';
import { dialogWidthCss, DANGER_TEXT, SEARCH_HIT } from '../../lib/popoverStyles';
import { ClaudeIcon } from './ClaudeIcon';
import { CodexIcon } from './CodexIcon';
import { ProjectFavicon } from './ProjectFavicon';
import { basename } from '../../lib/path-utils';
import { familyLabelForPath } from '../../lib/boardProjectsStore';
import type { Topic, SearchResult } from '../../types';
import type { ClosedTabRecord } from '../../state/pane/adapters';
import { searchApi } from '../../lib/api';
import { openTopicFromPalette, prefetchTopicTail } from './paletteOpenTopic';
import { keepOrder, rankOf } from './paletteStableOrder';
import { requestScrollToMessage } from '../../state/scrollToMessage';
import { PANE_CONFIG, tabTargetForPane } from '../../state/pane/adapters';
import { usePaneStore } from '../../state/pane/store';
import { useCopyTabLink } from '../../hooks/useCopyTabLink';
import { describeTabTarget } from '../../../../shared/tab-link';
import {
  MODAL_VEIL, MODAL_PANEL, MODAL_LAYER,
} from '../../lib/modalStyles';
import { useMobile } from '../../hooks/useMobile';
import { useModalDialog } from '../../hooks/useModalDialog';
import { useExitGhost } from '../../lib/exitGhost';
import { useT } from '../../hooks/useT';
import { isDesktop, shellKind } from '../../lib/shell';
import { rankPaths } from '../../lib/fuzzyScore';
import { buildAddMenuItems } from './addMenuItems';
import { buildHistoryRows, type HistoryRange, type HistoryRowKind } from '../../lib/historyRows';
import { HistoryFilters, type HistoryFiltersValue } from './HistoryFilters';
import { pagesSnapshot, subscribeSites } from '../../state/browserSiteHistory';
import { BrowserFavicon } from '../Browser/BrowserFavicon';
import { AddMenuIcon } from './AddMenuIcon';
import type { PaneType } from '../../types';
import { shortcut } from '../../lib/shortcutLabel';
import { homeCommands } from './paletteHomeCommands';
import { revealOffered } from '../../lib/revealInFinder';
import { serverHttpBase } from '../../lib/shell/net';
import { Spinner } from './Spinner';
import { readableAnswers } from '../../../../shared/open-questions';

export interface CommandAction {
  id: string;
  label: string;
  description?: string;
  icon: React.ReactNode | null;
  category: 'project' | 'topic' | 'action' | 'command' | 'file' | 'message' | 'recent-closed' | 'recent-file';
  shortcut?: string;
  action: () => void;
  /** Cheap warm-up run when the row is highlighted, ahead of Enter. */
  prefetch?: () => void;
  /** Raw content for highlight rendering in message results */
  _rawContent?: string;
  /** Sort timestamp used when mixing topics with recently-closed in the main list. */
  _ts?: number;
  /** Lowercased label and description, built once with the row so a keystroke does not redo it for every topic. */
  _hay?: string;
  /** Optional override for the row's title tooltip — used when the row
   *  carries a long path (cwd, file path) that we want fully revealed on
   *  hover, not just the truncated description. */
  titleOverride?: string;
  /** `data-testid` sulla riga. Lo usano le voci di CREAZIONE, che devono
   *  restare confrontabili col menu "+" (gate di parità ADD-09). */
  testId?: string;
}


/** The palette's height on desktop, whatever it shows: see the panel below. */
const PALETTE_HEIGHT = 'min(76vh, 600px)';

function getProjectDescription(projectPath: string): string {
  const parts = projectPath.split('/').filter(Boolean);
  if (parts.length === 0) return projectPath;
  const folderName = parts[parts.length - 1];
  const parentPath = parts.slice(0, -1).join('/');
  if (!parentPath) return folderName;
  const parentName = parentPath.split('/').pop() || parentPath;
  return `${folderName} (${parentName})`; // e.g., "topics-app (Projects)"
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  /** Result scope: 'all' (⌘K — topics, messages, files, everything),
   *  'projects' (⌘F — find/jump to a project; only project rows render) or
   *  'history' (the HISTORY: closed tabs and visited pages, one single list). */
  scope?: 'all' | 'projects' | 'history';
  topics: Record<string, Topic>;
  /** Known workspace project paths (same source the sidebar uses) — merged
   *  into the Projects list so ⌘F can jump to a project even when none of
   *  its chats are loaded as topics. */
  workspaceProjects?: string[];
  onOpenTopic: (id: string) => void;
  onOpenProject?: (projectPath: string) => void;
  onNewTopic: () => void;
  /** Apre il picker di sistema «Apri / Crea progetto». UNA prop: prima erano
   *  `onNewProject` e `onCreateProject`, due nomi che App cablava alla stessa
   *  funzione per alimentare due pill identiche. */
  onProjectPicker?: () => void;
  /** «Crea una pane di questo tipo nel contesto standalone». Sostituisce le
   *  vecchie onNewClaude/onNewCodex/onNewTerminal: le pill escono da
   *  `buildAddMenuItems`, quindi una callback per AGENTE non serve più — e
   *  serviva a produrre proprio la divergenza (opencode non c'era). */
  onAddPane?: (type: PaneType, subType?: string) => void;
  onToggleTheme: () => void;
  onOpenFileSearch?: () => void;
  /** "Reimposta pannelli al primo livello" — flattens the FOCUSED surface's
   *  split layout to a single row (App dispatches the per-window
   *  'topics:reset-split-layout' CustomEvent; the focused GroupLayout /
   *  PanelGrid listener acts). Always offered; a no-op when already flat. */
  onResetPanels?: () => void;
  onAutoTilePanels?: () => void;
  themeMode: string;
  projectPath?: string;
  onOpenFile?: (path: string, lineNumber?: number) => void;
  closedTabs?: ClosedTabRecord[];
  onReopenClosedTab?: (record: ClosedTabRecord) => void;
  /** Opens a history URL in a browser pane. Without it the page rows never
   *  show up at all: a row that leads nowhere is worse than a row that is
   *  simply missing. */
  onOpenHistoryUrl?: (url: string) => void;
}

/** Most topic rows the palette mounts for one query. */
const TOPIC_ROWS_MAX = 50;

export function CommandPalette({
  isOpen,
  onClose,
  scope = 'all',
  topics,
  workspaceProjects = [],
  onOpenTopic,
  onOpenProject,
  onNewTopic,
  onProjectPicker,
  onAddPane,
  onToggleTheme,
  onResetPanels,
  onAutoTilePanels,
  themeMode,
  projectPath,
  onOpenFile,
  closedTabs,
  onReopenClosedTab,
  onOpenHistoryUrl,
}: CommandPaletteProps) {
  const t = useT();
  // The machine's Processes read the usage hub: no hub, no entry (HUBBR-04).
  const hubPresent = useHubEverRead();
  const [query, setQuery] = useState('');
  // Row filtering runs on the deferred value so a keystroke paints the input first and the 1000-topic filters yield to it.
  const deferredQuery = useDeferredValue(query);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const pendingEnterRef = useRef(false);
  // The filters of the full history (HISTORY-03). They live here, next to the
  // query, because they reset with it every time the panel opens: a filter
  // left on from last time reads as history that went missing.
  const [historyKind, setHistoryKind] = useState<HistoryRowKind | undefined>(undefined);
  const [historyRange, setHistoryRange] = useState<HistoryRange>('all');

  // Le voci di CREAZIONE sono il menu "+" standalone — stesso modello, stesso
  // ordine, stesso insieme — rese come RIGHE della lista, non come pill.
  //
  // Erano pill in fondo, e da lì la tastiera non le raggiungeva: in ⌘K il fuoco
  // sta nel campo di ricerca, quindi la lettera nuda che apre una voce nel menu
  // "+" qui scriverebbe soltanto una lettera nella query. Dipingerla sarebbe
  // stato lo stesso errore del "⌘N" sulla riga New Chat — un hint falso.
  // Come righe invece ereditano le scorciatoie che in questa superficie
  // ESISTONO e che il footer già annuncia: ↑↓ per scorrere, ↵ per aprire. E si
  // possono cercare: "brow" trova Browser. In più la barra in fondo smette di
  // andare a capo, perché non porta più otto pill.
  const createItems = useMemo((): CommandAction[] =>
    buildAddMenuItems({
      scope: 'standalone',
      onNewChat: onNewTopic,
      onAddPane,
      onProjectPicker,
    }).map((item) => ({
      id: `create-${item.id}`,
      label: item.label,
      icon: <AddMenuIcon item={item} size={14} />,
      category: 'action' as const,
      shortcut: item.id === 'new-chat' && isDesktop ? shortcut('N') : undefined,
      testId: `cmdk-add-${item.id}`,
      action: () => { item.run(); onClose(); },
    })),
    [onNewTopic, onAddPane, onProjectPicker, onClose],
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /* «Quante colonne» e' la domanda di `isMobile`, non di `isTouch`: qui decide
     se la palette e' una scheda che galleggia o una pagina. Vedi useMobile. */
  const { isMobile } = useMobile();
  const [fileList, setFileList] = useState<string[]>([]);
  const [searchResults, setSearchResults] = useState<CommandAction[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  // A FAILED search is not an empty one. Without this flag a 500, a timeout or
  // a dropped network rendered the very same "no results" as a word that truly
  // is not there, which teaches the reader the wrong thing about their own
  // data. `FileSearch` already draws the two apart; this is the same shape.
  const [searchFailed, setSearchFailed] = useState(false);
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Debounced message search
  useEffect(() => {
    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    const q = query.trim();
    if (q.length < 2) {
      setSearchResults([]);
      setSearchLoading(false);
      setSearchFailed(false);
      return;
    }
    setSearchLoading(true);
    setSearchFailed(false);
    // The cleanup clears the timer but cannot recall a request already sent:
    // an older, slower query answering last would write its results under the
    // new one and switch the spinner off early (same fix as `FileSearch`).
    let stale = false;
    searchTimeout.current = setTimeout(async () => {
      try {
        const data = await searchApi.search(q, 20);
        if (stale) return;
        setSearchResults(
          data.results
            .filter((r: SearchResult) => r.topicId)
            .map((r: SearchResult) => {
              const roleLabel = r.role === 'user' ? 'You' : 'Assistant';
              const truncated = readableAnswers(r.content).slice(0, 80).replace(/\n/g, ' ');
              const dateStr = r.timestamp ? new Date(r.timestamp).toLocaleDateString() : '';
              return {
                id: `msg-${r.sessionKey}-${r.timestamp}`,
                label: `${roleLabel}: ${truncated}`,
                description: `${r.topicName}${dateStr ? ' · ' + dateStr : ''}`,
                // Topic chats carry no leading icon (agent brands live only on
                // Claude Code / Codex sessions, not on topic chats).
                icon: null,
                category: 'message' as const,
                action: () => {
                  // Register the jump target BEFORE opening — a fresh mount's
                  // load-complete pass must already find it (legacy JSONL hits
                  // carry no id → plain open, as before).
                  if (r.messageId) requestScrollToMessage(r.topicId!, r.messageId);
                  onOpenTopic(r.topicId!);
                  onClose();
                },
                _rawContent: r.content.slice(0, 200),
              };
            })
        );
      } catch {
        if (stale) return;
        setSearchResults([]);
        setSearchFailed(true);
      } finally {
        if (!stale) setSearchLoading(false);
      }
    }, 120);
    return () => {
      stale = true;
      if (searchTimeout.current) clearTimeout(searchTimeout.current);
    };
  }, [query, onOpenTopic, onClose]);

  // Fetch flat file list when palette opens with a project path. Skipped in
  // projects scope (⌘F) — only project rows render there. Guard the payload:
  // a malformed/mocked response without a `files` array must not poison the
  // searchFileItems memo (`undefined.filter` crashed the whole palette).
  useEffect(() => {
    if (projectPath && isOpen && scope !== 'projects') {
      // Staleness guard: the palette stays mounted while open, and ⌘1-9
      // switches focusedProjectPath (its capture-phase handler is NOT gated on
      // the palette). If project A's slow flatList resolves after B's, it must
      // not clobber B's list — the user would see/open paths from the wrong
      // project.
      let cancelled = false;
      // `const { … } = await import(…)` e non `import(…).then(({ … }) => …)`:
      // sono la stessa cosa a runtime, non per il cancello sul codice morto. Un
      // `import()` il cui risultato non finisce in una destrutturazione è OPACO
      // per knip, che non sapendo quali membri leggerai assume che li usi TUTTI
      // — e da lì in poi NESSUN export di quel modulo può più risultare morto.
      // Con `api.ts` (49 export, la superficie HTTP del client) questa riga da
      // sola teneva cieco il cancello sull'intero file. Guardia:
      // `bun run check:deadcode-blindspots`.
      void (async () => {
        const { filesApi } = await import('../../lib/api');
        try {
          const data = await filesApi.flatList(projectPath);
          if (!cancelled) setFileList(Array.isArray(data?.files) ? data.files : []);
        } catch { /* lista file non disponibile: la palette resta sui comandi */ }
      })();
      return () => { cancelled = true; };
    }
  }, [projectPath, isOpen, scope]);

  // ── Projects column (always visible accordion, left) ────────────────────
  const projectItems = useMemo((): CommandAction[] => {
    const recentProjects: string[] = (() => {
      try {
        const raw = localStorage.getItem('recent-projects');
        return raw ? JSON.parse(raw) : [];
      } catch { return []; }
    })();
    const projectPaths = new Set<string>();
    Object.values(topics).forEach(t => { if (t.projectPath) projectPaths.add(t.projectPath); });
    recentProjects.forEach(p => projectPaths.add(p));
    workspaceProjects.forEach(p => projectPaths.add(p));
    const ordered = [
      ...recentProjects.filter(p => projectPaths.has(p)),
      ...Array.from(projectPaths).filter(p => !recentProjects.includes(p)).sort(),
    ];
    return ordered.map(pp => ({
      id: `project-${pp}`,
      label: familyLabelForPath(pp),
      description: getProjectDescription(pp),
      // Real project icon when the folder ships a favicon / web-manifest /
      // index.html <link rel=icon> (resolved by /api/projects/icon); folders
      // without one render nothing (no fake folder glyph — same convention as
      // TopicTree).
      icon: <ProjectFavicon path={pp} size={14} />,
      category: 'project' as const,
      action: () => { onOpenProject?.(pp); onClose(); },
      titleOverride: pp, // Full path on hover
    }));
  }, [topics, workspaceProjects, onOpenProject, onClose]);

  // ── HISTORY (closed tabs + visited pages, one single list) ──
  //
  // They were two separate lists: closed tabs here, the browser pages inside
  // a dropdown on its own toolbar, per topic. Two places for the same question
  // ("where was I, take me back") means searching twice. The rows are built by
  // `buildHistoryRows`, which is pure and merges them by time; the only thing
  // decided here is what the click does, the one thing genuinely different
  // between the two: a tab REOPENS where it was, a URL opens in a browser pane.
  //
  // The query goes INTO `buildHistoryRows`, in both scopes that show these
  // rows (HISTORY-04): its rule is the history's only search rule (every word,
  // in any field, the URL included), and the cap comes after it. The palette
  // used to cut 40 rows first and then run its own substring match over them,
  // age text included: the 41st row could not be found at all, and "fa"
  // matched every closed tab. The full panel has no cap, the sources are
  // bounded already (50 closed tabs, 200 pages); ⌘K keeps its 40, applied
  // after the search.
  const pages = useSyncExternalStore(subscribeSites, pagesSnapshot, pagesSnapshot);
  const historySourceCount = (onReopenClosedTab ? closedTabs?.length ?? 0 : 0) + (onOpenHistoryUrl ? pages.length : 0);
  const historyItems = useMemo((): CommandAction[] => {
    const rows = buildHistoryRows({
      closedTabs: onReopenClosedTab ? closedTabs : [],
      pages: onOpenHistoryUrl ? pages : [],
      query: deferredQuery,
      kind: scope === 'history' ? historyKind : undefined,
      range: scope === 'history' ? historyRange : 'all',
      limit: scope === 'history' ? undefined : 40,
    });
    // The tab ⇧⌘T reopens (CMD-03), held by reference: the chord takes the
    // head of this same list. Matching by position pinned the hint on
    // whatever tab came first after a filter, or on no row at all when the
    // newest row was a page.
    const undoTarget = closedTabs?.[0];
    return rows.map((row) => {
      const record = row.record;
      const paneType = row.paneType;
      const icon = row.kind === 'page'
        ? <BrowserFavicon url={row.url ?? ''} faviconUrl={row.favicon} size={14} />
        : record?.terminal?.sessionType === 'claude-code'
          ? <ClaudeIcon size={14} />
          : record?.terminal?.sessionType === 'codex'
            ? <CodexIcon size={14} />
            : paneType === 'terminal'
              ? <TerminalSquare size={14} />
              : <RotateCcw size={14} />;
      const when = formatTimeAgo(row.at);
      const parts = [row.kind === 'page' ? when : `Chiusa ${when}`, row.detail].filter(Boolean);
      const config = paneType ? PANE_CONFIG[paneType] : undefined;
      return {
        id: `history-${row.id}`,
        label: row.label || config?.label || paneType || row.url || '',
        description: parts.join(' · '),
        icon,
        category: 'recent-closed' as const,
        _ts: row.at,
        shortcut: record !== undefined && record === undoTarget ? shortcut('T', { shift: true }) : undefined,
        titleOverride: row.url || record?.terminal?.cwd || record?.projectPath || undefined,
        testId: row.kind === 'tab' ? 'history-row-tab' : 'history-row-page',
        action: () => {
          if (row.kind === 'tab' && record && onReopenClosedTab) onReopenClosedTab(record);
          else if (row.url && onOpenHistoryUrl) onOpenHistoryUrl(row.url);
          onClose();
        },
      };
    });
  }, [closedTabs, pages, deferredQuery, scope, historyKind, historyRange, onReopenClosedTab, onOpenHistoryUrl, onClose]);

  // ── Topics for SEARCH (rendered only when there's a query, sorted by recency) ──
  // Includes ARCHIVED (= closed) topics on purpose: in the 2-state model a
  // closed topic is reopened by finding it here and selecting it (which
  // unarchives + opens via handleTopicClick/openPanel). Archived ones are
  // marked "chiuso" so the state is clear. NOT shown in the empty state
  // (the empty body renders only the Projects + Recently-closed columns).
  const topicItems = useMemo((): CommandAction[] => {
    return Object.values(topics)
      .map(topic => {
        // Guard against NaN — topics without updatedAt/createdAt (e.g. the
        // Master/system topics, or chats created before timestamps were
        // tracked) would otherwise produce NaN which corrupts sort order
        // and pins them silently at the top of the list.
        const raw = new Date(topic.updatedAt || topic.createdAt).getTime();
        const ts = Number.isFinite(raw) ? raw : 0;
        const projLabel = topic.projectPath ? familyLabelForPath(topic.projectPath) : undefined;
        const descBits = [topic.archived ? 'chiuso' : undefined, projLabel].filter(Boolean);
        const description = descBits.length ? descBits.join(' · ') : undefined;
        return {
          id: `topic-${topic.id}`,
          label: topic.name,
          description,
          icon: null,
          category: 'topic' as const,
          _ts: ts,
          _hay: `${topic.name}\n${description ?? ''}`.toLowerCase(),
          action: () => openTopicFromPalette(topic, onOpenTopic, onClose),
          prefetch: () => prefetchTopicTail(topic),
        };
      })
      .sort((a, b) => (b._ts || 0) - (a._ts || 0));
  }, [topics, onOpenTopic, onClose]);

  // ── «Copia link» della tab a fuoco ──────────────────────────────────────
  // La terza superficie dello stesso gesto (le altre due sono il menu della tab
  // e quello del topic in sidebar), con le stesse parole — useCopyTabLink.
  //
  // Il soggetto è la tab a fuoco a LIVELLO APP, letta dal pane-store: è la
  // stessa `focusedPaneId` che usePanelLifecycle tiene allineata alla superficie
  // attiva. Con una finestra di progetto a fuoco il link è quello del PROGETTO —
  // le sue tab interne non vivono nel pane-store, e per quelle il link si copia
  // dal loro menu contestuale, che il progetto ce l'ha per prop.
  const focusedPane = usePaneStore((s) => (s.focusedPaneId ? s.panes[s.focusedPaneId] ?? null : null));
  const focusedTabTarget = useMemo(
    () => (focusedPane ? tabTargetForPane(focusedPane) : null),
    [focusedPane],
  );
  const { copyTabLink } = useCopyTabLink();

  // ── Layout actions (searchable command rows, 'action' category) ─────────
  // "Reimposta pannelli" (collapse every split into one tabbed cell) and its
  // inverse "Disponi automaticamente" (auto-tile every pane into a balanced
  // grid). Offered when the host wires the callback; each no-ops when there's
  // nothing to do. Rendered in the query results, not the empty-state columns.
  const actionItems = useMemo((): CommandAction[] => {
    const items: CommandAction[] = [];
    if (focusedTabTarget) {
      items.push({
        id: 'copy-tab-link',
        label: 'Copia link alla tab',
        // Il target per esteso: dice QUALE tab si sta per copiare, che con la
        // palette aperta sopra tutto non è ovvio.
        description: describeTabTarget(focusedTabTarget),
        icon: <Link2 size={14} />,
        category: 'action' as const,
        action: () => { void copyTabLink(focusedTabTarget); onClose(); },
      });
    }
    if (onResetPanels) {
      items.push({
        id: 'reset-panels',
        label: 'Reimposta pannelli',
        description: 'Riunisce tutti i pannelli in uno solo (le schede restano aperte)',
        icon: <RotateCcw size={14} />,
        category: 'action' as const,
        action: () => { onResetPanels(); onClose(); },
      });
    }
    if (onAutoTilePanels) {
      items.push({
        id: 'auto-tile-panels',
        label: 'Disponi automaticamente',
        description: 'Dispone tutte le schede affiancate in una griglia bilanciata',
        icon: <Grid2x2 size={14} />,
        category: 'action' as const,
        action: () => { onAutoTilePanels(); onClose(); },
      });
    }
    if (hubPresent) {
      // ONE ENTRY PER PLACE OF THE HUB (HUBBR-19), in the map's order. Views
      // open through the utility bus; «Agenti e lavori» and «Contesto» are
      // levels of System, opened in the user menu; «Log» is a section of
      // Processes, opened on it.
      const utility = (type: string) => () => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type } }));
      const places: Array<[string, string, string, React.ReactNode, () => void]> = [
        ['accounts', 'accounts.open', 'accounts.openHint', <Gauge size={14} />, utility('accounts')],
        ['usage', 'usage.open', 'usage.openHint', <BarChart3 size={14} />, utility('dashboard')],
        ['processes', 'processes.open', 'processes.openHint', <MonitorCog size={14} />, utility('processes')],
        ['agents', 'agentsJobs.open', 'agentsJobs.openHint', <Bot size={14} />, () => openUserMenu('agents')],
        ['context', 'palette.context', 'palette.contextHint', <Layers size={14} />, () => openSystemPlace('harness')],
        ['features', 'features.open', 'features.openHint', <Blocks size={14} />, utility('features')],
        ['log', 'palette.log', 'palette.logHint', <ScrollText size={14} />, () => openProcessesLog()],
        ['automations', 'automations.open', 'automations.openHint', <Workflow size={14} />, utility('automations')],
        ['agent-sessions', 'agents.open', 'agents.openHint', <Bot size={14} />, utility('agents')],
      ];
      for (const [id, label, hint, icon, open] of places) {
        items.push({
          id,
          label: t(label),
          description: t(hint),
          icon,
          category: 'action' as const,
          testId: `palette-${id}`,
          action: () => { onClose(); open(); },
        });
      }
    }
    // Only in the app on the computer that holds them: elsewhere the server refuses (HOME-FILE-02).
    if (revealOffered(shellKind, serverHttpBase())) {
      items.push({
        id: 'home-files',
        label: t(/mac/i.test(navigator.platform) ? 'homeFiles.open.mac' : 'homeFiles.open.other'),
        description: t('homeFiles.openHint'),
        icon: <HardDrive size={14} />,
        category: 'action' as const,
        testId: 'palette-home-files',
        action: () => { onClose(); window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'home-files' } })); },
      });
    }
    // EVERY FORM BY ITS NAME (SETHOME-01): no «Settings» to open.
    items.push(...homeCommands(t, onClose));
    return items;
  }, [focusedTabTarget, copyTabLink, onResetPanels, onAutoTilePanels, onClose, t, hubPresent]);

  // ── File search results (only when query has text) ──────────────────────
  const searchFileItems = useMemo((): CommandAction[] => {
    if (!projectPath || !deferredQuery.trim() || !onOpenFile) return [];
    // Ordina PRIMA, taglia DOPO. Era il contrario, e il difetto si misura:
    // cercando `store.ts` gli 11 file veri esistevano nella lista e NESSUNO
    // entrava nelle 20 righe mostrate, perché il taglio prendeva i primi venti
    // che il filesystem aveva incontrato. `rankPaths` premia i caratteri
    // consecutivi e il nome del file sul path (lib/fuzzyScore) — lo stesso
    // matcher che usa la ricerca per nome di ⌘P: uno solo, non tre.
    return rankPaths(fileList, deferredQuery, 20)
      .map(f => {
        const name = basename(f) || f;
        return {
          id: `file-${f}`,
          label: name,
          description: f,
          icon: <File size={14} />,
          category: 'file' as const,
          action: () => { onOpenFile(projectPath + '/' + f); onClose(); },
        };
      });
  }, [projectPath, deferredQuery, fileList, onOpenFile, onClose]);

  // ── Query-based filtering ───────────────────────────────────────────────
  // Files are pre-filtered by the search effect above and the history by
  // `buildHistoryRows`; for the other lists we filter on label/description
  // here. With empty query everything is shown.
  const filterByQuery = useCallback((arr: CommandAction[]) => {
    if (!deferredQuery.trim()) return arr;
    const q = deferredQuery.toLowerCase();
    return arr.filter(a => {
      if (a._hay !== undefined) return a._hay.includes(q);
      return a.label.toLowerCase().includes(q) ||
        (a.description && a.description.toLowerCase().includes(q));
    });
  }, [deferredQuery]);

  const filteredProjects = useMemo(() => filterByQuery(projectItems), [projectItems, filterByQuery]);
  // Topic rows keep their order while the query stays the same; a new query
  // ranks them afresh (paletteStableOrder.ts).
  const topicOrderRef = useRef<{ query: string; rank: Map<string, number> } | null>(null);
  const filteredMain = useMemo(() => {
    const frozen = topicOrderRef.current?.query === deferredQuery ? topicOrderRef.current.rank : null;
    const ordered = keepOrder(filterByQuery(topicItems), frozen);
    topicOrderRef.current = { query: deferredQuery, rank: rankOf(ordered) };
    // A short query ("b") matches nearly every topic: mounting hundreds of rows
    // per keystroke is what made typing slow on a big workspace. The most recent
    // matches stay; typing more narrows the list to the one wanted.
    return ordered.length > TOPIC_ROWS_MAX ? ordered.slice(0, TOPIC_ROWS_MAX) : ordered;
  }, [topicItems, filterByQuery, deferredQuery]);
  const filteredActions = useMemo(() => filterByQuery(actionItems), [actionItems, filterByQuery]);
  const filteredCreate = useMemo(() => filterByQuery(createItems), [createItems, filterByQuery]);

  // Flat order for keyboard nav, matching the render order in each mode:
  //  · projects scope:   Projects only (⌘F — jump to a project)
  //  · empty (no query): Create → Projects → Recently-closed (Create on top by design)
  //  · query:            left column (Projects) THEN right column, top to bottom
  //                      (Create → Actions → Topics → Recently-closed → Files → Messages).
  //                      The render is two columns: Projects on the left, everything
  //                      else on the right. Enumerating Create first put index 0 on
  //                      the top-RIGHT row, so ↑↓ zig-zagged between columns.
  const allItems = useMemo(() => {
    if (scope === 'projects') return filteredProjects;
    // History is one single list: no projects, no actions, no topics. You get
    // here from the "Topics" menu to look for WHERE YOU WERE, and every other
    // row in here would be noise on that question.
    if (scope === 'history') return historyItems;
    // «Crea» sta in cima anche a query vuota: in una palette vuota la cosa piu'
    // azionabile e' quella che fa nascere qualcosa, ed e' l'unico modo per cui
    // le frecce ci arrivino sopra (prima era una barra di pill, fuori dalla
    // navigazione da tastiera).
    if (!deferredQuery.trim()) return [...filteredCreate, ...filteredProjects, ...historyItems];
    return [...filteredProjects, ...filteredCreate, ...filteredActions, ...filteredMain, ...historyItems, ...searchFileItems, ...searchResults];
  }, [scope, deferredQuery, filteredProjects, filteredCreate, filteredActions, historyItems, filteredMain, searchFileItems, searchResults]);

  // O(1) id→index lookup, built once per `allItems` change. Rendering each
  // section calls `indexOf` per row; a findIndex there made render O(n²) over
  // the result list — this Map keeps it linear.
  const indexById = useMemo(() => {
    const m = new Map<string, number>();
    allItems.forEach((it, i) => m.set(it.id, i));
    return m;
  }, [allItems]);

  // Reset selection on filter change
  useEffect(() => {
    setSelectedIndex(0);
  }, [deferredQuery, historyKind, historyRange]);

  // Reset on open. Il focus iniziale sull'input lo mette useModalDialog qui
  // sotto — un solo posto che decide dove va il focus, invece di un setTimeout
  // che corre contro il render.
  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setHistoryKind(undefined);
      setHistoryRange('all');
      setSelectedIndex(0);
      setSearchResults([]);
      setSearchLoading(false);
    }
  }, [isOpen]);

  // Escape chiude, il Tab resta dentro, il focus torna da dove è partito.
  // L'Escape stava sull'input (React onKeyDown): valeva solo col cursore lì
  // dentro, e il Tab usciva sulla pagina coperta.
  useModalDialog({ open: isOpen, onClose, panelRef, initialFocusRef: inputRef });
  // App unmounts the palette on close; the veil and the card fade out as a
  // copy (lib/exitGhost) instead of vanishing in one frame.
  const rootRef = useRef<HTMLDivElement>(null);
  useExitGhost(rootRef, isOpen, 'modal');

  // The highlighted result warms its chat tail, so Enter finds the read done.
  // Held back a beat: the row that appears under a keystroke is selected in the
  // same commit, and a read started there competes with the frame that paints it.
  useEffect(() => {
    const item = allItems[selectedIndex];
    if (!item?.prefetch) return;
    const timer = setTimeout(() => item.prefetch?.(), 150);
    return () => clearTimeout(timer);
  }, [allItems, selectedIndex]);

  // Keyboard navigation
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex(i => Math.min(i + 1, allItems.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex(i => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // The rows still belong to an earlier keystroke: Enter would open
      // whatever that stale list had first. Wait for the rows of this query.
      if (query !== deferredQuery) {
        pendingEnterRef.current = true;
        return;
      }
      if (allItems[selectedIndex]) {
        allItems[selectedIndex].action();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  }, [allItems, selectedIndex, onClose, query, deferredQuery]);

  // Runs the Enter that came in while the rows were behind the typed query.
  useEffect(() => {
    if (!pendingEnterRef.current || query !== deferredQuery) return;
    pendingEnterRef.current = false;
    allItems[0]?.action();
  }, [query, deferredQuery, allItems]);

  // A filter is picked with the pointer, and the keyboard carries on from the
  // field: ↑↓ and ↵ are handled there, and a focus left on the button would
  // switch them off. Not on a phone: there is no ↑↓ to carry on with, and a
  // focus() inside the tap is what makes iOS raise the software keyboard over
  // the list the tap just filtered. Same gate as the key hints below.
  const changeHistoryFilters = useCallback((next: HistoryFiltersValue) => {
    setHistoryKind(next.kind);
    setHistoryRange(next.range);
    setSelectedIndex(0);
    if (!isMobile) inputRef.current?.focus();
  }, [isMobile]);

  // Keep the selected row in view. On a new query or filter too, not only on
  // the index: a keystroke resets the selection to 0, and when it already was 0
  // a column scrolled down with the trackpad kept the selected row out of sight.
  // Not on any change of the list: it changes on every topic:updated (the end
  // of a turn in any chat), and a finger scroll leaves the selection on 0.
  useEffect(() => {
    // On a phone the two columns stack into one: projects first, then the
    // create group, then the history. The default selection (0) is the new
    // chat entry of the create group, drawn
    // BELOW the whole project list, so following it opened the search
    // scrolled to the bottom with the first projects cut off. Nobody arrows
    // through a phone's list: there the default row stays put and the list
    // starts from its top.
    if (isMobile && selectedIndex === 0) {
      if (listRef.current) listRef.current.scrollTop = 0;
      return;
    }
    const el = listRef.current?.querySelector(`[data-cmd-idx="${selectedIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, query, historyKind, historyRange, scope, isMobile]);

  if (!isOpen) return null;

  // Each rendered row needs a stable global index for keyboard nav. We build
  // the indices in the same order `allItems` enumerates them so arrow keys
  // and rendered selection stay in sync.
  const indexOf = (id: string) => indexById.get(id) ?? -1;
  const renderRow = (item: CommandAction, opts?: { compact?: boolean; highlight?: boolean }) => {
    const idx = indexOf(item.id);
    return (
      <PaletteRow
        key={item.id}
        item={item}
        idx={idx}
        // Under a finger there is no keyboard cursor: a tinted first row read as already chosen.
        selected={!isMobile && idx === selectedIndex}
        onHover={setSelectedIndex}
        compact={opts?.compact}
        highlightTerm={opts?.highlight ? query : undefined}
      />
    );
  };

  // One body, two frames: the desktop card and the phone's door sheet.
  const paletteBody = (
    <>
        {/* Search input */}
        {isMobile && <DoorSheetHeader title={t('palette.sheetTitle')} onClose={onClose} closeLabel={t('common.close')} />}
        <div className={`flex items-center flex-shrink-0 ${isMobile ? 'px-3 py-1.5' : 'gap-3 px-4 py-3 border-b border-app-border'}`}>
          {!isMobile && <Search size={16} className="text-app-text-secondary flex-shrink-0" />}
          {/* The design system's search field, the same as every other
              search of the app; on a phone the finger size (44 tall, body-size
              text so iOS does not zoom on focus). On the desktop the header is
              the box, so the field is bare, and plain text: WebKit's native
              clear cross would sit next to the ESC hint. */}
          <TextField
            inputRef={inputRef}
            type={isMobile ? 'search' : 'text'}
            bare={!isMobile}
            icon={isMobile ? Search : undefined}
            size={isMobile ? 'lg' : 'md'}
            value={query}
            onChange={setQuery}
            onKeyDown={handleKeyDown}
            ariaLabel={t('palette.search')}
            testId="command-palette-input"
            placeholder={scope === 'projects' ? t('palette.searchProjects') : scope === 'history' ? t('palette.searchHistory') : projectPath ? t('palette.searchWithFiles') : t('palette.search')}
            className="flex-1"
          />
          {/* Il suggerimento del tasto vale per chi ha un tasto. Su un telefono
              e' inchiostro che dice come uscire da una porta che non c'e'. */}
          {!isMobile && <kbd className="kbd">ESC</kbd>}
        </div>

        {scope === 'history' && (
          <HistoryFilters kind={historyKind} range={historyRange} isMobile={isMobile} onChange={changeHistoryFilters} />
        )}

        {/* Body. Empty (no query) = two side-by-side columns:
            Ultimi progetti | Chiuse di recente. With a query = one full-width
            results list with plain section labels (no collapsible accordions). */}
        <div className="flex-1 min-h-0 flex flex-col">
          {scope === 'history' ? (
            /* HISTORY: one full-width list, closed tabs and pages merged by
               time. The same row as the normal palette, so the two surfaces
               cannot tell the same story in two different ways. */
            <div ref={listRef} className="flex-1 min-w-0 overflow-y-auto py-1" role="listbox" aria-label={t('palette.history')} data-testid="palette-history">
              <SectionHeader label={t('palette.history')} count={historyItems.length} countTestId="palette-history-count" />
              {historyItems.length > 0 ? (
                historyItems.map(item => renderRow(item, { highlight: !!query.trim() }))
              ) : historySourceCount === 0 ? (
                <EmptyState variant="panel" title={t('palette.noHistory')} />
              ) : historyKind !== undefined || historyRange !== 'all' ? (
                /* Rows exist and the filters hid them all: say so, and offer
                   the way back without touching what was typed. With only a
                   query active there is nothing to reset, so it is the plain
                   «no results» of every other search. */
                <EmptyState
                  variant="panel"
                  title={t('palette.historyFiltered')}
                  action={
                    <button
                      type="button"
                      data-testid="history-filter-reset"
                      onClick={() => changeHistoryFilters({ kind: undefined, range: 'all' })}
                      className={`inline-flex items-center rounded-md px-3 font-medium text-primary hover:bg-primary/10 ${
                        isMobile ? 'h-11 text-prose' : 'py-1 text-compact'
                      }`}
                    >
                      {t('palette.historyShowAll')}
                    </button>
                  }
                />
              ) : (
                <EmptyState variant="panel" title={t('palette.noResults')} />
              )}
            </div>
          ) : scope === 'projects' ? (
            /* ⌘F — projects scope: one full-width list, find/jump to a project. */
            <div ref={listRef} className="flex-1 min-w-0 overflow-y-auto py-1" role="listbox" aria-label={t('names.projects')}>
              <SectionHeader label={'Projects'} count={filteredProjects.length} />
              {filteredProjects.length > 0 ? (
                filteredProjects.map(item => renderRow(item, { highlight: !!query.trim() }))
              ) : (
                <EmptyState variant="panel" title={t('names.noProjects')} />
              )}
            </div>
          ) : !query.trim() ? (
            <div ref={listRef} className={`flex-1 min-h-0 flex ${isMobile ? 'flex-col overflow-y-auto' : ''}`}>
              {/* Ultimi progetti */}
              {/* Impilate, le sezioni prendono l'altezza che serve loro e scorre
                  il contenitore: `flex-1` le spartirebbe a meta' lo schermo,
                  lasciando un vuoto sotto la lista corta. */}
              <section className={`min-w-0 py-1 ${isMobile ? 'flex-none border-b border-app-border' : 'flex-1 overflow-y-auto border-r border-app-border'}`}>
                <SectionHeader label={t('palette.recentProjects')} count={filteredProjects.length} />
                {filteredProjects.length > 0 ? (
                  filteredProjects.map(item => renderRow(item, { compact: !isMobile }))
                ) : (
                  <EmptyState variant="section" title={t('palette.noProject')} />
                )}
              </section>
              {/* Crea + Chiuse di recente. «Crea» sta in cima perche' a palette
                  vuota e' la colonna delle cose che si FANNO, mentre a sinistra
                  ci sono quelle che si ritrovano. */}
              <section className={`min-w-0 py-1 ${isMobile ? 'flex-none' : 'flex-1 overflow-y-auto'}`}>
                <SectionHeader label={t('palette.create')} />
                {filteredCreate.map(item => renderRow(item, { compact: !isMobile }))}
                <SectionHeader label={t('palette.history')} count={historyItems.length} divided />
                {historyItems.length > 0 ? (
                  historyItems.map(item => renderRow(item, { compact: !isMobile }))
                ) : (
                  <EmptyState variant="section" title={t('palette.noHistory')} />
                )}
              </section>
            </div>
          ) : (
            <div ref={listRef} className={isMobile
              ? 'flex-1 min-h-0 flex flex-col overflow-y-auto'
              : 'flex-1 min-h-0 grid grid-cols-2 gap-0'}>
              {/* Left: Projects (always visible). Su mobile «a sinistra» non
                  esiste: due colonne da 150px troncano ogni riga a nulla, quindi
                  le due sezioni si impilano e scorre il contenitore. */}
              <section className={`min-w-0 py-1 ${isMobile ? 'flex-none border-b border-app-border' : 'overflow-y-auto border-r border-app-border'}`}>
                <SectionHeader label={t('palette.projects')} count={filteredProjects.length} />
                {filteredProjects.length > 0 ? (
                  filteredProjects.map(item => renderRow(item, { highlight: !!query.trim() }))
                ) : (
                  <EmptyState variant="section" title={t('palette.noResults')} />
                )}
              </section>
              {/* Right: other results (Actions, Topics, Files, Messages) */}
              <section className={`min-w-0 py-1 ${isMobile ? 'flex-none' : 'overflow-y-auto'}`} role="listbox" aria-label={t('palette.results')}>
                {/* The search DID NOT ANSWER: say so, above whatever local rows
                    are still valid. Saying "no results" here would blame the
                    query for a failure of the server. */}
                {searchFailed && (
                  <div data-testid="palette-search-error" className={`px-3 py-4 text-center text-compact leading-4 ${DANGER_TEXT}`}>
                    {t('palette.searchFailed')}
                  </div>
                )}
                {allItems.length === 0 && !searchLoading && !searchFailed ? (
                  <EmptyState variant="panel" title={t('palette.noResults')} />
                ) : (
                  <>
                    {filteredCreate.length > 0 && (
                      <>
                        <SectionHeader label={t('palette.create')} />
                        {filteredCreate.map(item => renderRow(item, { highlight: true }))}
                      </>
                    )}
                    {filteredActions.length > 0 && (
                      <>
                        <SectionHeader label="Azioni" />
                        {filteredActions.map(item => renderRow(item, { highlight: true }))}
                      </>
                    )}
                    {filteredMain.length > 0 && (
                      <>
                        <SectionHeader label="Topic" />
                        {filteredMain.map(item => renderRow(item, { highlight: true }))}
                      </>
                    )}
                    {historyItems.length > 0 && (
                      <>
                        <SectionHeader label={t('palette.history')} />
                        {historyItems.map(item => renderRow(item, { highlight: true }))}
                      </>
                    )}
                    {searchFileItems.length > 0 && (
                      <>
                        <SectionHeader label="File" />
                        {searchFileItems.map(item => renderRow(item, { highlight: true }))}
                      </>
                    )}
                    {(searchResults.length > 0 || searchLoading) && (
                      <SectionHeader label={t('palette.section.messages')} rightSlot={searchLoading ? <Spinner size="xs" tone="current" /> : null} />
                    )}
                    {searchResults.map(item => renderRow(item, { highlight: true }))}
                  </>
                )}
              </section>
            </div>
          )}
        </div>

        {/* Barra dei COMANDI globali — due voci, una riga, non va piu' a capo.
            Le voci di creazione se ne sono andate da qui: erano otto pill che
            mandavano la barra su tre righe e che la tastiera non raggiungeva.
            Ora sono righe nella sezione «Crea», dove frecce e ↵ funzionano e
            si possono cercare. La barra resta per cio' che non e' un
            risultato: preferenze e tema. */}
        <div className="border-t border-app-border px-2 py-1.5 flex items-center gap-1 flex-shrink-0">
          {/* Le pill di creazione NON sono più una lista scritta a mano: escono
              dallo STESSO modello del menu "+" (`buildAddMenuItems`, scope
              standalone). Prima erano due elenchi paralleli e divergevano —
              qui mancavano opencode, Browser e Board generale.
              ⌘N è legato senza condizioni (useKeyboardShortcuts) ma ci ARRIVA
              solo nel guscio desktop: in una scheda del browser il tasto se lo
              tiene il browser. Per questo l'hint è gated su `isDesktop`. */}
          {/* THE THEME PILL SAYS WHERE YOU ARE: the icon and the name of the
              current theme. It had two icons for three states (the sun only on
              Dark, the moon on both Light and System), so it said neither the
              theme in force nor the next one. The click still cycles. */}
          <ActionPill
            isMobile={isMobile}
            icon={themeMode === 'light' ? <Sun size={12} /> : themeMode === 'dark' ? <Moon size={12} /> : <Monitor size={12} />}
            label={`${t('appearance.theme')}: ${t(`appearance.theme.${themeMode === 'light' || themeMode === 'dark' ? themeMode : 'system'}`)}`}
            testId="palette-theme-pill"
            onClick={() => { onToggleTheme(); onClose(); }}
          />
        </div>

        {/* Footer hints. Tre frecce, un invio e un escape: e' il vocabolario di
            una tastiera. Su un telefono non c'e' nessuno dei tre, e la riga
            toglie spazio proprio alla lista che deve leggersi. */}
        {!isMobile && (
          <div className="px-4 py-1.5 border-t border-app-border flex items-center gap-4 text-mini text-app-text-muted flex-shrink-0">
            <span className="flex items-center gap-1"><kbd className="kbd">↑↓</kbd> {t('palette.hint.navigate')}</span>
            <span className="flex items-center gap-1"><kbd className="kbd">↵</kbd> {t('palette.hint.open')}</span>
            <span className="flex items-center gap-1"><kbd className="kbd">esc</kbd> {t('palette.hint.close')}</span>
          </div>
        )}
    </>
  );

  return (
    <div
      ref={rootRef}
      data-testid="command-palette"
      // Which scope the palette was opened in, stated in the DOM. The only
      // other outward sign is the input placeholder, and that one is
      // translated: reading the scope off it makes a gate that turns red the
      // day the UI speaks another language, while saying nothing about the
      // scope itself.
      data-scope={scope}
      className={`fixed inset-0 ${MODAL_LAYER} flex items-start justify-center pt-[12vh]`}
      onClick={isMobile ? undefined : onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t('names.palette')}
    >
      {!isMobile && <div className={MODAL_VEIL} data-testid="command-palette-veil" />}
      {isMobile && <div className="fixed inset-0 bg-scrim modal-backdrop-enter" onClick={onClose} aria-hidden="true" />}
      {isMobile ? (
        // The phone: the bottom doors' one sheet (`DoorSheet`), the same frame
        // as Waiting and New. It used to be a full-screen page of its own.
        <DoorSheet panelRef={panelRef} ariaLabel={t('palette.sheetTitle')} testId="command-palette-sheet" onClick={e => e.stopPropagation()}>
          {paletteBody}
        </DoorSheet>
      ) : (
      <div
        ref={panelRef}
        className={`relative flex shrink-0 flex-col ${MODAL_PANEL}`}
        onClick={e => e.stopPropagation()}
        // A FIXED height, not a ceiling: sized by its content, the card grew
        // and shrank on every keystroke as the results changed, and the footer
        // and the rows under the pointer jumped with it. Fixed-size palettes
        // (Raycast, Linear) keep the box still and scroll the results inside.
        style={{ height: PALETTE_HEIGHT, width: dialogWidthCss('reader') }}
      >
        {paletteBody}
      </div>
      )}
    </div>
  );
}

// ─── Subcomponents ──────────────────────────────────────────────────────────

/** The one heading of every section of the palette: same inset as its rows, an optional count. */
function SectionHeader({ label, rightSlot, count, countTestId, divided }: { label: string; rightSlot?: React.ReactNode; count?: number; countTestId?: string; divided?: boolean }) {
  return (
    <div className={`px-3 py-1.5 text-mini font-semibold text-app-text-muted uppercase tracking-wider flex items-center gap-1.5 ${divided ? 'mt-1 border-t border-app-border pt-2' : ''}`}>
      {label}
      {!!count && <span data-testid={countTestId} className="text-app-text-tertiary font-normal">{count}</span>}
      {rightSlot}
    </div>
  );
}

interface PaletteRowProps {
  item: CommandAction;
  idx: number;
  selected: boolean;
  onHover: (idx: number) => void;
  compact?: boolean;
  highlightTerm?: string;
}

function PaletteRow({ item, idx, selected, onHover, compact, highlightTerm }: PaletteRowProps) {
  // Fixed row height keeps closed-tabs, topics, files etc. visually aligned
  // even when some have a description line and some don't. The icon slot is
  // a fixed 14×14 box (rendered empty when item.icon is null) so labels
  // line up across rows with and without icon.
  const rowHeight = compact ? 'h-9' : 'h-11';
  return (
    <button
      role="option"
      aria-selected={selected}
      data-cmd-idx={idx}
      data-testid={item.testId}
      onClick={item.action}
      // Only a pointer that really moves takes the selection. Chromium (and
      // WebView2 on Windows) fires mouseenter when a row slides under a
      // pointer at rest, after a filter or a search reflows the list: that
      // silently moved ↵ onto another row. WebKit waits for a real move.
      onMouseMove={selected ? undefined : () => onHover(idx)}
      title={item.titleOverride || item.description}
      className={`w-full px-3 ${rowHeight} flex items-center gap-2.5 text-left transition-colors ${
        selected
          ? 'bg-primary/10 text-primary dark:text-primary-dark'
          : 'text-app-text hover:bg-app-hover'
      }`}
    >
      <span
        className={`w-3.5 h-3.5 flex items-center justify-center flex-shrink-0 ${
          selected ? 'text-primary dark:text-primary-dark' : 'text-app-text-muted'
        }`}
        aria-hidden={!item.icon}
      >
        {item.icon}
      </span>
      <span className="flex-1 min-w-0 flex flex-col justify-center">
        <span className={`${compact ? 'text-compact' : 'text-prose'} font-medium truncate block leading-tight`}>
          {highlightTerm ? highlightQuery(item.label, highlightTerm) : item.label}
        </span>
        {item.description && (
          <span className="text-mini text-app-text-muted truncate block leading-tight mt-0.5">
            {item.description}
          </span>
        )}
      </span>
      {item.shortcut && (
        <kbd className="kbd flex-shrink-0">{item.shortcut}</kbd>
      )}
    </button>
  );
}

/**
 * `py-1` la teneva a 24,5px misurati: meno di un dito. Su mobile diventa alta
 * 44 e il suggerimento del tasto sparisce, perche' su un telefono annuncia una
 * scorciatoia che non si puo' premere.
 */
function ActionPill({ icon, label, shortcut, onClick, testId, isMobile }: {
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  onClick: () => void;
  testId?: string;
  isMobile?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className={`inline-flex items-center gap-1.5 px-2.5 font-medium text-app-text-muted hover:text-app-text hover:bg-app-hover rounded-md transition-colors flex-shrink-0 whitespace-nowrap ${
        isMobile ? 'h-11 text-prose' : 'py-1 text-mini'
      }`}
      title={shortcut ? `${label} (${shortcut})` : label}
    >
      {icon} {label}
      {shortcut && !isMobile && <kbd className="kbd ml-1 opacity-60">{shortcut}</kbd>}
    </button>
  );
}

function formatTimeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return 'ora';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m fa`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h fa`;
  const days = Math.floor(hours / 24);
  return `${days}g fa`;
}

/**
 * Marks every word of the query, not the whole phrase: the history matches
 * word by word (HISTORY-04), so a two-word query often has no contiguous
 * occurrence to mark. The words go into one alternation, longest first,
 * because an alternation takes the first branch that matches: `(git|github)`
 * over "github" would mark "git" alone. The captured group is what gets
 * marked, which after a `split` is every odd index.
 */
function highlightQuery(text: string, query: string): React.ReactNode {
  const words = query.split(/\s+/).filter(Boolean);
  if (words.length === 0) return text;
  const pattern = [...new Set(words)]
    .sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const parts = text.split(new RegExp(`(${pattern})`, 'gi'));
  return parts.map((part, i) =>
    i % 2 === 1
      ? <mark key={i} className={`${SEARCH_HIT} rounded px-0.5`}>{part}</mark>
      : part
  );
}
