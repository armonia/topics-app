/**
 * The new tab: one field for a chat, a page, a file and a command.
 *
 * What a text can become is decided by `lib/newtabClassify`, a pure function:
 * the first row is what Enter does, ⌘Enter always goes to the chat. What
 * happens then is `lib/newTabLaunch`: the tab stays where it is and changes
 * type. This file is the field between the two.
 *
 * It is mounted by the browser pane in place of the native placeholder. ON TOP
 * of it would be useless: a native view composites above the DOM, and without a
 * placeholder nobody gives it a rectangle, so it stays off screen.
 *
 * THE KEYBOARD. The caret never leaves the field: the rows are options of its
 * listbox (`aria-activedescendant`), so typing and choosing are one gesture.
 * The focus is taken in the layout phase of the mount, before the first paint,
 * or the keys typed right after opening the tab would go nowhere.
 */
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AppWindow, Bot, ChevronDown, Clock, FilePlus, FileText, Folder, FolderOpen, FolderPlus, Globe, History, MessageSquare, MessageSquarePlus, Play, Search,
  SquareKanban, SquareTerminal, TextSearch, X,
} from 'lucide-react';
import { BrowserFavicon } from './BrowserFavicon';
import { KeyHint, NewTabForget, NewTabOption, NewTabSpace, type NewTabRow } from './NewTabRows';
import { NewTabProject } from './NewTabProject';
import { AddMenuIcon } from '../Shared/AddMenuIcon';
import { buildAddMenuItems, type AddMenuItem } from '../Shared/addMenuItems';
import { useToast } from '../Shared/Toast';
import { toNavigableUrl } from '../../lib/browserNavUrl';
import {
  mergeLateRows, newFileCandidates, newTabCandidates, openFileCandidates, projectRows, scriptCommand, slugNewTabNoteName,
  webOnlyRows, wideResults, type NewTabCandidate, type WideGroupId,
} from '../../lib/newtabClassify';
import '../../lib/newTabLauncher';
import { launchNewTab, type NewTabSeat, type NewTabTarget, type PastedImage } from '../../lib/newTabLaunch';
import { ApiError, filesApi } from '../../lib/api';
import { boardApi } from '../../lib/board';
import { addBoardProject, familyLabelForPath, useNewProjectDir } from '../../lib/boardProjectsStore';
import { isDesktop } from '../../lib/shell';
import { resolveEffectiveProvider } from '../../lib/effortTiers';
import { catalogModelLabel } from '../../lib/modelLabel';
import { openHome } from '../../lib/openHome';
import { MOD, shortcut } from '../../lib/shortcutLabel';
import { useClosedTabs } from '../../state/pane/adapters';
import { normalizeTerminalAgent, TERMINAL_AGENT_LABELS } from '../../lib/terminalAgents';
import { TERMINAL_AGENT_TYPES, type TerminalAgentType } from '../../../../shared/terminal-session-types';
import { useBoardAttention, useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { forgetSite, rankSites, siteKeyOf, sitesSnapshot, subscribeSites } from '../../state/browserSiteHistory';
import { addCatalogue } from '../../lib/i18n';
import NEW_TAB_IT from '../../lib/i18n-new-tab-it';
import NEW_TAB_EN from '../../lib/i18n-new-tab-en';
import { isComposingKey } from '../../lib/isComposingKey';
import { dropDraft, keepImages, keepProject, keepText, keptImages, keptProject, keptText, noteCleared, takeCleared } from '../../lib/newTabDraft';
import { NewTabAgentMenu } from './NewTabAgentMenu';
import { timeAgo } from '../../lib/timeAgo';
import { closeTabSheet } from '../../state/tabSheet';
import { isUtilityPanelType } from '../../state/pane/adapters/utilityPanelId';
import { usePaneStore } from '../../state/pane/store';
import { historyCandidates, NEW_TAB_PLACES, noteProjectFile, useFileRoots, useNewTabIndex, type NewTabPlaceId } from '../../hooks/useNewTabIndex';
import { useFieldActions } from '../../hooks/useFieldActions';
import { useMessageSearch } from '../../hooks/useMessageSearch';
import { useMobile } from '../../hooks/useMobile';
import { useTopics } from '../../contexts/TopicsContext';
import { requestScrollToMessage } from '../../state/scrollToMessage';
import { readableAnswers } from '../../../../shared/open-questions';
import { openTopicFromPalette, prefetchTopicTail } from '../Shared/paletteOpenTopic';
import { keepOrder, rankOf } from '../Shared/paletteStableOrder';
import { HistoryFilters, type HistoryFiltersValue } from '../Shared/HistoryFilters';
import { EmptyState } from '../Shared/EmptyState';
import { Button } from '../../ui/primitives/Button';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { useT } from '../../hooks/useT';

addCatalogue('it', NEW_TAB_IT);
addCatalogue('en', NEW_TAB_EN);

const ICON = 16;
/** The sites are one line: as many as the pane has room for, a readable name each. */
const SITES_MAX = 6;
/** A box holds the whole name of most sites on one line; a longer one takes two. */
const SITE_MIN_PX = 160;
const RESUME_MAX = 4;
const SCRIPTS_MAX = 3;
/** One box for all of them: five side by side weigh more than the field. */
const TERMINAL_AGENTS: ReadonlySet<string> = new Set(TERMINAL_AGENT_TYPES.filter((a) => a !== 'shell'));
/** The scripts a person starts by hand, when a project declares fifty. */
const USUAL_SCRIPTS = ['dev', 'start', 'test', 'build'];
/** Esc empties a text this short, and undo brings it back; a longer one stays. */
const ESCAPE_CLEARS_MAX = 120;

/** What the field is limited to: a page, a new file, or one list (⌘P, ⇧⌘P, the history). */
export type FieldScope = 'web' | 'file' | 'files' | 'projects' | 'history';
type Asked = FieldScope | null;

const PLACEHOLDER: Record<FieldScope, string> = {
  web: 'newTab.placeholder.web', file: 'newTab.placeholder.file', files: 'newTab.placeholder.files',
  projects: 'newTab.placeholder.projects', history: 'newTab.placeholder.history',
};
const WIDE_TITLE: Record<WideGroupId, string> = {
  chats: 'newTab.wide.chats', projects: 'palette.projects', actions: 'newTab.wide.actions', files: 'newTab.wide.files', history: 'palette.history',
};
const NO_ROOTS: readonly string[] = [];

interface NewTabPageProps {
  onNavigate: (url: string) => void;
  projectPath?: string;
  /** The tab, when it can become something other than a page. */
  seat?: NewTabSeat;
  /** On screen: a hidden pane must not take the caret. */
  active?: boolean;
  /** The field stands over the page (⌘K, ⌘P): it starts limited to `scope`,
   *  lists everything the text names, and Escape closes it. */
  over?: { scope: FieldScope | null; roots: readonly string[]; onClose: () => void };
  /** Grows when the pane wants the caret back (a native view took it). */
  focusRequest?: number;
}

const isEditable = (el: Element | null): boolean =>
  !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable);

function readImage(file: File): Promise<PastedImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ dataUrl: String(reader.result), mimeType: file.type });
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function NewTabPage({ onNavigate, projectPath: ownProject, seat, active = true, over, focusRequest = 0 }: NewTabPageProps) {
  const tr = useT();
  const toast = useToast();
  const listId = useId();
  const seatId = seat?.paneId;
  const [text, setTextState] = useState(() => keptText(seatId));
  const setText = useCallback((next: string) => { setTextState(next); keepText(seatId, next); }, [seatId]);
  const [images, setImagesState] = useState(() => keptImages(seatId));
  const imagesRef = useRef(images);
  const setImages = useCallback((change: (prev: readonly PastedImage[]) => readonly PastedImage[]) => {
    imagesRef.current = change(imagesRef.current);
    keepImages(seatId, imagesRef.current);
    setImagesState(imagesRef.current);
  }, [seatId]);
  const [asked, setAsked] = useState<Asked>(over?.scope ?? null);
  const [historyFilter, setHistoryFilter] = useState<HistoryFiltersValue>({ kind: undefined, range: 'all' });
  const [projectPath, setProjectState] = useState(() => keptProject(seatId, ownProject));
  const setProjectPath = useCallback((path: string | undefined) => { setProjectState(path); keepProject(seatId, path); }, [seatId]);
  /** The highlighted row, by key, for the text it was chosen on. */
  const [picked, setPicked] = useState<{ on: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const canConvert = !!seat;
  const { index, projects, agents, latest, scriptsKnown } = useNewTabIndex({ projectPath, seatPaneId: seat?.paneId, canConvert });
  const fileRoots = useFileRoots(asked === 'files' ? over?.roots ?? NO_ROOTS : NO_ROOTS);
  const actions = useFieldActions(seatId);
  const topics = useTopics();
  // The tab ⇧⌘T reopens, by reference: the head of the list the chord reads (HISTORY-05).
  const lastClosed = useClosedTabs().closedTabs[0];
  const messages = useMessageSearch(text, !!over && !asked);
  const { isMobile } = useMobile();
  const lit = useBoardAttention(projectPath).count;
  // The count kept on the device until the board has answered.
  const waitingCards = useBoardWorkCounts(projectPath, lit).find((c) => c.kind === 'needsYou')?.n ?? 0;
  const sites = useSyncExternalStore(subscribeSites, sitesSnapshot, sitesSnapshot);
  const [siteRoom, setSiteRoom] = useState(SITES_MAX);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const agentBox = useRef<HTMLDivElement>(null);
  const { snapshot } = useProvidersSnapshot();
  const projectName = projectPath ? familyLabelForPath(projectPath) : undefined;
  const newProjectDir = useNewProjectDir(asked === 'projects');

  // ── The caret ─────────────────────────────────────────────────────────────

  const focusField = useCallback(() => inputRef.current?.focus({ preventScroll: true }), []);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    if (!active || typeof document === 'undefined') return;
    // Opening the tab asks for the caret. Coming back to it, or a native view
    // letting go of the keyboard, does not take it from a field in use.
    if (mounted.current && isEditable(document.activeElement)) return;
    mounted.current = true;
    focusField();
  }, [active, focusRequest, focusField]);

  // A long text has room: the field grows up to half of the pane, then scrolls.
  // Again at every width: measured in a pane still being laid out, an empty field would stay tall.
  const grow = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = Math.max(120, (rootRef.current?.clientHeight ?? 0) / 2);
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, []);
  useLayoutEffect(grow, [grow, text, asked]);
  // The rows scroll under the field: a new text starts from its first row, which is the chosen one.
  // Not on any change of the list: a chat updated meanwhile must not move what a finger scrolled.
  useLayoutEffect(() => { if (over && rootRef.current) rootRef.current.scrollTop = 0; }, [over, text, asked, historyFilter]);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const fit = () => {
      grow();
      setSiteRoom(Math.max(2, Math.min(SITES_MAX, Math.floor(Math.min(el.clientWidth, 712) / SITE_MIN_PX))));
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, [grow]);

  // ── What the text can become ──────────────────────────────────────────────

  const hasImages = images.length > 0;
  const fresh = useMemo(() => {
    if (asked === 'web') return webOnlyRows(text, index);
    if (asked === 'file') return newFileCandidates(text, index);
    if (asked === 'files') return openFileCandidates(text, fileRoots, projectPath);
    if (asked === 'projects') return projectRows(text, index);
    if (asked === 'history') return historyCandidates(index, text, historyFilter);
    return newTabCandidates(text, index, { images: hasImages });
  }, [text, index, hasImages, asked, fileRoots, projectPath, historyFilter]);
  // The rows of one text only grow: a list that lands late (files, scripts, a
  // chat renamed meanwhile) goes below what is already under the fingers.
  const sameText = `${asked ?? ''}\n${hasImages}\n${projectPath ?? ''}\n${historyFilter.kind ?? ''}${historyFilter.range}\n${text}`;
  const [wideRank, setWideRank] = useState<{ on: string; rank: Map<string, number> | null }>({ on: '', rank: null });
  const [shown, setShown] = useState({ on: sameText, from: fresh, rows: fresh });
  let candidates = shown.rows;
  if (shown.on !== sameText || shown.from !== fresh) {
    candidates = shown.on === sameText ? mergeLateRows(shown.rows, fresh, asked ? Infinity : undefined) : fresh;
    setShown({ on: sameText, from: fresh, rows: candidates });
  }

  // ── What a choice does ────────────────────────────────────────────────────

  /** One at a time: a second Enter while the first is leaving opens nothing. */
  const once = async (work: () => Promise<boolean>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (await work()) dropDraft(seatId);
    } catch (e) {
      console.error('[new tab]', e);
      toast.error(tr('newTab.failed'));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const launch = (target: NewTabTarget) => {
    if (!seat) return;
    closeTabSheet();
    void once(() => launchNewTab(target, seat));
  };
  const navigate = (url: string) => { closeTabSheet(); setText(''); onNavigate(url); };
  const emit = (name: string, detail: Record<string, unknown>) => window.dispatchEvent(new CustomEvent(name, { detail }));
  /** Goes to something already open or already there: this tab has no more to do. */
  const goTo = (go: () => void) => { go(); launch({ kind: 'close' }); };

  const ask = (row?: Extract<NewTabCandidate, { kind: 'ask' }>) => launch({
    kind: 'chat', projectPath, text: row?.text ?? text, images,
    filePath: row?.filePath && projectPath ? `${projectPath}/${row.filePath}` : undefined,
  });

  /** Writes a file of the project and becomes its editor. A name already taken
   *  is opened, never overwritten; a note takes the next free one instead. */
  const makeFile = (name: string, content?: string) => {
    if (!projectPath || !seat) return;
    const root = projectPath;
    closeTabSheet();
    void once(async () => {
      let path = name;
      for (let n = 2; ; n++) {
        try {
          await filesApi.create(`${root}/${path}`);
          if (content !== undefined) await filesApi.save(`${root}/${path}`, content);
          break;
        } catch (e) {
          const taken = e instanceof ApiError && e.status === 409;
          if (taken && content === undefined) break;
          if (!taken || n > 20) { toast.error(tr('newTab.fileFailed')); return false; }
          path = name.replace(/(\.[^.]+)$/, `-${n}$1`);
        }
      }
      noteProjectFile(root, path);
      return launchNewTab({ kind: 'file', projectPath: root, path: `${root}/${path}` }, seat);
    });
  };

  const openProject = (path: string) => goTo(() => emit('topics:open-project', { projectPath: path }));
  const makeProject = (name: string) => {
    if (!seat) return;
    void once(async () => {
      let made;
      try { made = await boardApi.createProject(name); } catch (e) {
        console.error('[new tab] project', e);
        toast.error(tr('newTab.projectFailed'));
        return false;
      }
      addBoardProject(made);
      emit('topics:open-project', { projectPath: made.path });
      return launchNewTab({ kind: 'close' }, seat);
    });
  };
  /** The same field, limited: `query` is what is already being looked for. */
  const askFor = (what: Asked, query = '') => { setAsked(what); setText(query); focusField(); };

  const openPlace = (id: NewTabPlaceId) => {
    const place = NEW_TAB_PLACES[id];
    if ('page' in place) { goTo(() => emit('topics:open-utility', { type: place.page })); return; }
    // A form opens in its own home, over whatever is there: the tab stays.
    setText('');
    openHome(place.home);
  };

  /** The site and its pages leave the history, and with them every row they gave. */
  const forget = (url: string) => {
    forgetSite(siteKeyOf(url));
    setShown({ on: '', from: [], rows: [] });
    focusField();
  };

  /** Does it, and leaves: over the page the field closes, a tab stays empty. */
  const act = (run: () => void) => {
    if (over) over.onClose(); else setText('');
    run();
  };
  const openChatAt = (topicId: string, messageId?: string) => {
    // Before the chat opens: its first load must already find where to go.
    if (messageId) requestScrollToMessage(topicId, messageId);
    const open = () => emit('topics:open-topic', { topicId, mode: 'permanent', reveal: true });
    const topic = topics[topicId];
    if (topic) openTopicFromPalette(topic, open, () => launch({ kind: 'close' }));
    else goTo(open);
  };

  const startAgent = (agent: TerminalAgentType) => launch({ kind: 'terminal', projectPath, agent });
  const openBoard = () => {
    if (projectPath) launch({ kind: 'view', projectPath, type: 'kanban' });
    else goTo(() => emit('topics:open-utility', { type: 'board' }));
  };

  // ── Wording the choices ───────────────────────────────────────────────────

  const model = useMemo(() => {
    const now = resolveEffectiveProvider(snapshot?.providers ?? [], null, undefined);
    return now ? catalogModelLabel(snapshot, now.provider, now.model) : undefined;
  }, [snapshot]);
  const where = projectName && model ? tr('newTab.ask.in', { project: projectName, model })
    : projectName ? tr('newTab.ask.inOnly', { project: projectName })
      : model ? tr('newTab.ask.with', { model }) : undefined;

  const wording = (c: NewTabCandidate): NewTabRow => {
    const base = { key: c.key, kind: c.kind };
    switch (c.kind) {
      case 'ask': {
        const alone = candidates.length === 1 || c.text.length > 40;
        return {
          ...base, chat: true, icon: <MessageSquarePlus size={ICON} />, verb: tr('newTab.ask.verb'), value: c.text,
          text: c.about === 'page' ? tr('newTab.ask.page') : c.about === 'file' ? tr('newTab.ask.file') : c.about === 'command' ? tr('newTab.ask.command')
            : c.about === 'images' || alone ? tr('newTab.ask.text') : tr('newTab.ask.word', { text: c.text }),
          detail: c.about === 'file' ? tr('newTab.ask.fileAttached') : c.about === 'images' ? tr('newTab.ask.imageAttached') : where,
          run: () => ask(c),
        };
      }
      case 'slash':
        return { ...base, icon: <MessageSquarePlus size={ICON} />, verb: tr('newTab.slash.verb'), text: tr('newTab.slash.text', { cmd: c.command }), detail: where, value: c.command, run: () => launch({ kind: 'chat', projectPath, draft: c.command }) };
      case 'chat': {
        const when = timeAgo(c.at);
        return {
          ...base, icon: <MessageSquare size={ICON} />, verb: tr('newTab.chat.verb'), text: c.name, value: c.topicId,
          detail: c.projectPath ? tr('newTab.chat.in', { when, project: familyLabelForPath(c.projectPath) }) : tr('newTab.chat.when', { when }),
          ...(topics[c.topicId]?.archived ? { detail: tr('newTab.chat.closed', { when }) } : {}),
          run: () => openChatAt(c.topicId),
          warm: () => { const t = topics[c.topicId]; if (t) prefetchTopicTail(t); },
        };
      }
      case 'project':
        return { ...base, icon: <Folder size={ICON} />, verb: tr('newTab.projectOpen.verb'), text: c.name, value: c.path, run: () => openProject(c.path) };
      case 'projects':
        return { ...base, icon: <Folder size={ICON} />, verb: tr('newTab.projects.verb'), text: tr('newTab.projects.text'), value: '', run: () => askFor('projects') };
      case 'create-project':
        return { ...base, icon: <FolderPlus size={ICON} />, verb: tr('newTab.createProject.verb'), text: c.name, detail: newProjectDir ? tr('newTab.createProject.in', { dir: newProjectDir }) : undefined, value: c.name, run: () => makeProject(c.name) };
      case 'history-all':
        return { ...base, icon: <History size={ICON} />, verb: tr('newTab.history.all.verb'), text: tr('newTab.history.all.text'), value: c.query, run: () => askFor('history', c.query) };
      case 'tab':
        return { ...base, icon: <AppWindow size={ICON} />, verb: tr('newTab.tab.verb'), text: c.name, value: c.url, run: () => goTo(() => usePaneStore.getState().dispatch({ type: 'FOCUS_PANE', payload: { id: c.paneId } })) };
      case 'url':
        return {
          ...base, forget: c.at ? () => forget(c.url) : undefined, value: c.url, text: c.name, run: () => navigate(c.url),
          icon: c.favicon ? <BrowserFavicon url={c.url} faviconUrl={c.favicon} size={ICON} /> : c.at ? <History size={ICON} /> : <Globe size={ICON} />,
          verb: tr(c.at ? 'newTab.seen.verb' : 'newTab.url.verb'), detail: c.at ? tr('newTab.seen.when', { when: timeAgo(c.at) }) : undefined,
        };
      case 'web':
        return { ...base, icon: <Globe size={ICON} />, verb: tr('newTab.web.verb'), text: tr('newTab.quoted', { text: c.query }), value: c.query, run: () => navigate(toNavigableUrl(c.query)) };
      case 'file': {
        const folder = c.path.includes('/') ? c.path.slice(0, c.path.lastIndexOf('/')) : '';
        const root = c.root ?? projectPath;
        const project = root ? familyLabelForPath(root) : '';
        return {
          ...base, icon: <FileText size={ICON} />, verb: tr('newTab.file.verb'), text: c.path.slice(c.path.lastIndexOf('/') + 1), value: c.path,
          detail: folder ? tr('newTab.file.in', { project, folder }) : tr('newTab.file.root', { project }),
          run: () => { if (root) launch({ kind: 'file', projectPath: root, path: `${root}/${c.path}` }); },
        };
      }
      case 'create-file':
        return { ...base, icon: <FilePlus size={ICON} />, verb: tr('newTab.createFile.verb'), text: c.path, detail: tr('newTab.createFile.in', { project: projectName ?? '' }), value: c.path, run: () => makeFile(c.path) };
      case 'search-text':
        return { ...base, icon: <TextSearch size={ICON} />, verb: tr('newTab.searchText.verb'), text: tr('newTab.searchText.text', { text: c.query }), detail: tr('newTab.createFile.in', { project: projectName ?? '' }), value: c.query, run: () => emit('topics:search-files', { projectPath, query: c.query }) };
      case 'run':
        return {
          ...base, icon: <SquareTerminal size={ICON} />, verb: tr('newTab.run.verb'), text: tr('newTab.run.text'), value: c.command,
          detail: !projectName ? tr('newTab.run.home') : tr(c.script ? 'newTab.run.script' : 'newTab.run.in', { project: projectName }),
          run: () => launch({ kind: 'terminal', projectPath, agent: 'shell', command: c.command, title: c.script }),
        };
      case 'action': {
        const action = actions.find((a) => a.id === c.id);
        return { ...base, icon: action?.icon, text: action?.label ?? '', detail: action?.hint, value: c.id, run: () => { if (action) act(action.run); } };
      }
      case 'agent':
        return { ...base, icon: <SquareTerminal size={ICON} />, verb: tr('newTab.agent.verb'), text: TERMINAL_AGENT_LABELS[normalizeTerminalAgent(c.agent)], detail: projectName ? tr('newTab.run.in', { project: projectName }) : tr('newTab.run.home'), value: c.agent, run: () => startAgent(normalizeTerminalAgent(c.agent)) };
      case 'place':
        return { ...base, icon: <AppWindow size={ICON} />, verb: tr('newTab.place.verb'), text: tr(NEW_TAB_PLACES[c.id as NewTabPlaceId].label), value: c.id, run: () => openPlace(c.id as NewTabPlaceId) };
      case 'history': {
        const { row } = c;
        const when = timeAgo(row.at);
        return {
          ...base, value: row.id, text: row.label, verb: tr(row.record ? 'newTab.history.reopen' : 'newTab.seen.verb'),
          icon: row.url ? <BrowserFavicon url={row.url} faviconUrl={row.favicon} size={ICON} /> : <Clock size={ICON} />,
          detail: [tr(row.record ? 'newTab.history.closed' : 'newTab.seen.when', { when }), row.detail].filter(Boolean).join(' · '),
          keys: row.record && row.record === lastClosed ? shortcut('T', { shift: true }) : undefined,
          mark: asked === 'history' ? text : undefined,
          forget: row.url && !row.record ? () => forget(row.url!) : undefined,
          run: () => { if (row.record) launch({ kind: 'reopen', record: row.record }); else if (row.url) navigate(row.url); },
        };
      }
      case 'note': {
        const name = `${slugNewTabNoteName(text.trim())}.md`;
        return { ...base, icon: <FilePlus size={ICON} />, verb: tr('newTab.note.verb'), text: '', detail: tr('newTab.note.in', { name, project: projectName ?? '' }), value: name, run: () => makeFile(name, text.trim()) };
      }
    }
  };

  // ── The empty page: resume, create, run ───────────────────────────────────

  const empty = !text.trim() && !hasImages && !asked;
  const recent: NewTabRow[] = !empty ? [] : [
    ...(canConvert ? index.sources.chats : [])
      .filter((c) => !projectPath || c.projectPath === projectPath)
      .map((c) => ({ at: c.at, row: { key: `chat:${c.id}`, kind: 'chat', value: c.id, icon: <MessageSquare size={ICON} />, text: c.name, detail: tr('newTab.resume.chat', { when: timeAgo(c.at) }), run: wording({ key: '', kind: 'chat', topicId: c.id, name: c.name, at: c.at }).run } as NewTabRow })),
    ...index.sources.history
      // A page seen belongs to no project: inside one only its own tabs count.
      .filter((h) => (canConvert || !h.record) && h.paneType !== 'chat' && (!projectPath || !canConvert || h.record?.projectPath === projectPath))
      .map((h) => ({ at: h.at, row: { ...wording({ key: `history:${h.id}`, kind: 'history', row: h }), verb: undefined } })),
  ].sort((a, b) => b.at - a.at).map((r) => r.row);

  // WHAT ARRIVES LATE MOVES NOTHING ALREADY DRAWN. The places are given when the
  // empty page appears: what is known then, plus one kept for the file the
  // server still has to name. A chat or a card that comes later waits for the
  // next time the page is shown; a row already here only changes its words.
  const [places, setPlaces] = useState<{ scope: string | undefined; recent: string[]; board: boolean; file: boolean } | null>(null);
  let given = places;
  if (!empty) {
    if (places) setPlaces(null);
  } else if (!places || places.scope !== projectPath) {
    const board = canConvert && waitingCards > 0;
    const file = canConvert && !!projectPath && latest !== null;
    given = { scope: projectPath, board, file, recent: recent.slice(0, RESUME_MAX - Number(board) - Number(file)).map((r) => r.key) };
    setPlaces(given);
  }
  /** `null` holds a place: its row is not known yet, or is gone. */
  const resume: { key: string; row: NewTabRow | null }[] = !empty || !given ? [] : [
    ...given.recent.map((key) => ({ key, row: recent.find((r) => r.key === key) ?? null })),
    ...(given.board ? [{ key: 'board-waiting', row: waitingCards > 0 ? { key: 'board-waiting', kind: 'board', value: String(waitingCards), icon: <SquareKanban size={ICON} />, text: tr(waitingCards === 1 ? 'newTab.resume.board.one' : 'newTab.resume.board', { n: waitingCards }), run: openBoard } : null }] : []),
    ...(given.file ? [{ key: 'latest-file', row: latest && projectPath ? { key: 'latest-file', kind: 'file', value: latest.path, icon: <FileText size={ICON} />, text: latest.path.slice(latest.path.lastIndexOf('/') + 1), detail: tr('newTab.resume.file', { when: timeAgo(latest.at) }), run: () => launch({ kind: 'file', projectPath, path: `${projectPath}/${latest.path}` }) } : null }] : []),
  ];
  const topSites = !empty || !scriptsKnown ? [] : rankSites(sites, siteRoom).map((site) => ({ key: `site:${site.host}`, site, run: () => navigate(site.url) }));

  const addable = !empty || !canConvert ? [] : buildAddMenuItems({
    scope: projectPath ? 'project' : 'standalone',
    onNewChat: () => launch({ kind: 'chat', projectPath }),
    onAddPane: (type, sub) => {
      if (type === 'browser') askFor('web');
      else if (type === 'terminal') startAgent(normalizeTerminalAgent(sub));
      else if (projectPath) launch({ kind: 'view', projectPath, type });
      else if (isUtilityPanelType(type)) goTo(() => emit('topics:open-utility', { type }));
    },
  });
  /** Only what this machine can start, the last one used first. */
  const agentItems = (agents ?? []).flatMap((id) => addable.filter((item) => item.id === id));
  const named: Record<string, string> = { browser: tr('newTab.create.web'), files: tr('newTab.create.files') };
  const boxOf = (item: AddMenuItem) => ({
    key: `create:${item.id}`, id: item.id as string, label: named[item.id] ?? item.label, run: item.run,
    // In ink, not in the menu's colours: coloured glyphs in a grid compete with the field.
    icon: <AddMenuIcon item={item.icon.kind === 'lucide' ? { ...item, icon: { ...item.icon, color: undefined } } : item} size={15} />,
  });
  const create = [
    ...addable.filter((item) => !TERMINAL_AGENTS.has(item.id)).flatMap((item) => (item.id === 'browser' && projectPath
      ? [boxOf(item), { key: 'create:file', id: 'file', label: tr('newTab.create.file'), icon: <FilePlus size={15} />, run: () => askFor('file') }]
      : [boxOf(item)])),
    // One agent needs no menu, unless it is Claude Code, whose row says how it starts.
    ...(agentItems.length === 1 && agentItems[0].id !== 'claude-code' ? agentItems.map(boxOf)
      : agentItems.length > 0 ? [{ key: 'create:agent', id: 'agent', label: tr('newTab.create.agent'), icon: <Bot size={15} />, run: () => setAgentsOpen(true) }]
        // This machine has not answered yet: the box waits in its place, inert.
        : agents === null && addable.length > 0 ? [{ key: 'create:agent', id: 'agent', label: tr('newTab.create.agent'), icon: <Bot size={15} />, run: () => {} }] : []),
    ...(addable.length > 0 ? [{ key: 'create:project', id: 'project', label: tr('newTab.create.project'), icon: <FolderPlus size={15} />, run: () => askFor('projects') }] : []),
  ];
  // Full rows at every width: five, four or three a row by how many there are;
  // where one is still left alone it takes the space of two.
  const across = create.length % 4 === 0 ? 4 : create.length % 5 === 0 ? 5 : create.length % 3 === 0 ? 3 : 4;
  const wideEnd = create.length % across === across - 1 ? '@xl/newtab:last:col-span-2' : '@xl/newtab:last:col-span-1';

  const scripts: NewTabRow[] = !empty || !canConvert ? [] : [...index.sources.scripts]
    .map((s, i) => ({ s, rank: USUAL_SCRIPTS.includes(s.name) ? USUAL_SCRIPTS.indexOf(s.name) : USUAL_SCRIPTS.length + i }))
    .sort((a, b) => a.rank - b.rank).slice(0, SCRIPTS_MAX)
    .map(({ s }) => ({ key: `script:${s.name}`, kind: 'run', value: scriptCommand(s), icon: <Play size={ICON} />, text: s.name, mono: true, run: () => launch({ kind: 'terminal', projectPath, agent: 'shell', command: scriptCommand(s), title: s.name }) }));

  // ── The keyboard ──────────────────────────────────────────────────────────

  const rows = candidates.map(wording);
  // The Mac's own folder panel, where the app has one: any folder is a project.
  if (asked === 'projects' && isDesktop) {
    rows.push({ key: 'project-folder', kind: 'project-folder', value: '', icon: <FolderOpen size={ICON} />, verb: tr('newTab.projectFolder.verb'), text: tr('newTab.projectFolder.text'), run: () => goTo(() => emit('topics:open-project-picker', {})) });
  }
  const inShort = new Set(candidates.map((c) => c.key));
  const wide = over && !asked && !hasImages ? wideResults(text, index, inShort).map((g) => ({ id: g.id, rows: keepOrder(g.rows.map((c) => ({ id: c.key, c })), wideRank.on === sameText ? wideRank.rank : null).map(({ c }) => ({ ...wording(c), mark: text })) })) : [];
  // A chat that moves while the text stays the same (a turn that ends) must not
  // move under the eyes: the first order given to a text is kept.
  if (wideRank.on !== sameText && over) setWideRank({ on: sameText, rank: rankOf(wide.flatMap((g) => g.rows.map((r) => ({ id: r.key })))) });
  const said: NewTabRow[] = messages.hits.map((hit, i) => ({
    key: `message:${hit.sessionKey}:${hit.messageId ?? i}`, kind: 'message', value: hit.topicId!, icon: <MessageSquare size={ICON} />,
    text: readableAnswers(hit.content).slice(0, 160).replace(/\s+/g, ' '), mark: text, verb: tr(hit.role === 'user' ? 'newTab.said.you' : 'newTab.said.agent'), detail: hit.topicName,
    run: () => openChatAt(hit.topicId!, hit.messageId ?? undefined),
  }));
  /** Everything the arrows walk, top to bottom as it is drawn. */
  const choices: { key: string; run: () => void; warm?: () => void }[] = empty ? [...resume.flatMap(({ row }) => (row ? [row] : [])), ...create, ...scripts, ...topSites] : [...rows, ...wide.flatMap((g) => g.rows), ...said];
  const chosen = picked?.on === sameText ? choices.findIndex((c) => c.key === picked.key) : -1;
  // With a text the first row is already chosen; on the empty page nothing is,
  // and Enter there opens an empty chat.
  const activeAt = chosen >= 0 ? chosen : empty ? -1 : 0;
  const activeKey = choices[activeAt]?.key;
  // The chat under the choice reads its tail ahead of Enter; a beat later, so
  // it does not compete with the frame that draws the row.
  const warmRef = useRef<(() => void) | undefined>(undefined);
  warmRef.current = choices[activeAt]?.warm;
  useEffect(() => {
    const timer = setTimeout(() => warmRef.current?.(), 150);
    return () => clearTimeout(timer);
  }, [activeKey]);
  const optionId = (key: string) => `${listId}-${key}`;
  const pick = (key: string) => setPicked({ on: sameText, key });

  const submit = () => {
    const choice = choices[activeAt];
    if (choice) choice.run();
    else if (empty && canConvert) launch({ kind: 'chat', projectPath });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(e)) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !text) {
      // The field's own undo knows nothing of a text the page took away.
      const back = takeCleared();
      if (back) { e.preventDefault(); e.stopPropagation(); setText(back); }
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canConvert) {
      e.preventDefault();
      e.stopPropagation();
      ask(candidates.find((c) => c.kind === 'ask'));
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && choices.length > 0 && (!text.includes('\n') || chosen >= 0)) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = choices[activeAt < 0 ? (step > 0 ? 0 : choices.length - 1) : (activeAt + step + choices.length) % choices.length];
      pick(next.key);
      document.getElementById(optionId(next.key))?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Backspace' && !text && asked) {
      e.preventDefault();
      setAsked(null);
    } else if (e.key === 'Escape') {
      // The capture wrapper above this pane keeps the keys from the document,
      // so the sheet's own Esc is forwarded by hand.
      e.preventDefault();
      e.stopPropagation();
      closeTabSheet();
      if (over) { noteCleared(text); over.onClose(); return; }
      if (picked) setPicked(null);
      else if (asked) setAsked(null);
      else if (text.length <= ESCAPE_CLEARS_MAX) { noteCleared(text); setText(''); }
    }
  };

  const onPaste = (e: React.ClipboardEvent) => {
    if (!canConvert) return;
    const pictures = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (pictures.length === 0) return;
    e.preventDefault();
    void Promise.all(pictures.map(readImage)).then((read) => setImages((prev) => [...prev, ...read]));
  };

  const placeholder = tr(asked ? PLACEHOLDER[asked] : 'newTab.placeholder');
  const filtered = historyFilter.kind !== undefined || historyFilter.range !== 'all';
  const looksLikeCommand = candidates[0]?.kind === 'run';
  const option = (row: NewTabRow) => (
    <NewTabOption key={row.key} id={optionId(row.key)} row={row} active={row.key === activeKey} enterLabel={tr('newTab.enter')} modLabel={MOD} forgetLabel={tr('newTab.forget', { host: siteKeyOf(row.value) })} onHover={() => pick(row.key)} />
  );
  const heading = 'mb-1.5 text-compact font-semibold text-app-text-secondary';
  /** Over the page the rows scroll under the field; in a tab they are its card. */
  const listed = !empty && rows.length > 0 && (
    <div role={over ? 'group' : 'listbox'} id={over ? undefined : listId} aria-label={tr('newTab.results')} className={over ? '' : 'border-t border-app-border p-1.5'} data-testid="new-tab-rows">
      {rows.map(option)}
    </div>
  );
  const group = (id: string, title: string, list: NewTabRow[]) => list.length > 0 && (
    <div key={id} role="group" aria-label={title} className="mt-3" data-testid={`new-tab-wide-${id}`}>
      <p className={`${heading} px-2.5`}>{title}</p>
      {list.map(option)}
    </div>
  );
  const nothing = !empty && asked !== 'file' && asked !== 'files' && choices.length === 0
    || (asked === 'files' && fileRoots.length > 0 && !!text.trim() && rows.length === 0 && fileRoots.every((r) => r.known));

  return (
    <div ref={rootRef} className="@container/newtab relative min-h-0 flex-1 overflow-auto bg-app-bg" data-testid="browser-new-tab" onPaste={onPaste} aria-busy={busy}>
      <div className={over ? 'w-full pb-4' : 'mx-auto w-full max-w-178 px-3 pb-8 pt-3 @xl/newtab:px-4 @xl/newtab:pt-28'}>
        <div className={over ? 'sticky top-0 z-10 border-b border-app-border bg-surface' : 'overflow-hidden rounded-lg border border-app-border bg-surface shadow-lg max-md:bg-app-input'}>
          <div className="flex min-h-13 items-start gap-2.5 px-3.5 py-2">
            <Search size={17} className={`flex-shrink-0 text-app-text-muted ${isMobile ? 'mt-3.5' : 'mt-2.5 coarse:mt-3.5'}`} aria-hidden="true" />
            <textarea
              ref={inputRef}
              rows={1}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={placeholder}
              role="combobox"
              aria-label={placeholder}
              aria-expanded={choices.length > 0}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeKey ? optionId(activeKey) : undefined}
              enterKeyHint="go"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              data-testid="browser-new-tab-input"
              className={`min-w-0 flex-1 resize-none bg-transparent text-title font-normal leading-6 text-app-text outline-none placeholder:text-app-placeholder ${isMobile ? 'py-2.5' : 'py-1.5 coarse:py-2.5'} ${looksLikeCommand ? 'font-mono' : ''}`}
            />
            {canConvert && (
              <div className={`flex flex-shrink-0 items-center ${isMobile ? 'h-11' : 'h-9 coarse:h-11'}`}>
                <NewTabProject tall={isMobile} projects={projects} value={projectPath} onChange={setProjectPath} onClosed={focusField} />
              </div>
            )}
          </div>
          {hasImages && (
            <div className="flex flex-wrap gap-2 px-3.5 pb-3" data-testid="new-tab-images">
              {images.map((img, i) => (
                <div key={i} className="relative">
                  <img src={img.dataUrl} alt={tr('newTab.image')} className="h-16 max-w-32 rounded border border-app-border object-cover" />
                  <button
                    type="button"
                    onClick={() => { setImages((prev) => prev.filter((_, at) => at !== i)); focusField(); }}
                    aria-label={tr('newTab.image.remove')}
                    title={tr('newTab.image.remove')}
                    className="tap-expand absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-app-border bg-elevated text-app-text-secondary hover:text-app-text"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}
          {asked === 'history' && <HistoryFilters {...historyFilter} isMobile={isMobile} onChange={(next) => { setHistoryFilter(next); if (!isMobile) focusField(); }} />}
          {!over && listed}
          {!over && !empty && rows.length > 2 && canConvert && (
            <div className="flex flex-wrap gap-4 border-t border-app-border bg-elevated px-3.5 py-2 text-mini text-app-text-muted @max-xl/newtab:hidden" aria-hidden="true">
              <span className="flex items-center gap-1.5"><KeyHint>↑</KeyHint><KeyHint>↓</KeyHint>{tr('newTab.hint.move')}</span>
              <span className="flex items-center gap-1.5"><KeyHint>{MOD}</KeyHint><KeyHint>{tr('newTab.enter')}</KeyHint>{tr('newTab.hint.chat')}</span>
              <span className="flex items-center gap-1.5"><KeyHint>{tr('newTab.escape')}</KeyHint>{tr('newTab.hint.back')}</span>
            </div>
          )}
        </div>
        <p className="sr-only" role="status">
          {!empty && choices.length > 0 ? tr(choices.length === 1 ? 'newTab.count.one' : 'newTab.count', { n: choices.length }) : ''}
        </p>

        {over && !empty && (
          <div id={listId} role="listbox" aria-label={tr('newTab.results')} className="px-1.5 pt-1.5">
            {asked === 'history' && <p className={`${heading} px-2.5 pt-1`}>{tr('palette.history')} <span data-testid="palette-history-count" className="font-normal">{rows.length}</span></p>}
            {listed}
            {wide.map((g) => group(g.id, tr(WIDE_TITLE[g.id]), g.rows))}
            {group('messages', tr('palette.section.messages'), said)}
          </div>
        )}
        {asked === 'files' && over?.roots.length === 0 && (
          <p className="px-4 pt-4 text-center text-compact text-app-text-muted" data-testid="file-search-no-project">{tr('fileSearch.noProject', { keys: shortcut('P', { shift: true }) })}</p>
        )}
        {asked === 'files' && fileRoots.some((r) => r.failed) && (
          <p role="alert" className="px-4 pt-3 text-compact text-app-text-muted" data-testid="file-search-partial">
            {tr('newTab.filesFailed', { projects: fileRoots.filter((r) => r.failed).map((r) => familyLabelForPath(r.root)).join(', ') })}
          </p>
        )}
        {over && !asked && messages.loading && <p className="px-4 pt-3 text-mini text-app-text-muted" data-testid="new-tab-searching">{tr('newTab.searching')}</p>}
        {over && !asked && messages.failed && <p role="alert" className="px-4 pt-3 text-compact text-app-text-muted" data-testid="palette-search-error">{tr('palette.searchFailed')}</p>}
        {nothing && (
          <EmptyState
            title={tr(asked === 'history' && index.sources.history.length === 0 ? 'palette.noHistory' : asked === 'history' && filtered ? 'palette.historyFiltered' : 'palette.noResults')}
            action={asked === 'history' && filtered && index.sources.history.length > 0
              ? <Button variant="ghost" testId="history-filter-reset" onClick={() => { setHistoryFilter({ kind: undefined, range: 'all' }); if (!isMobile) focusField(); }}>{tr('palette.historyShowAll')}</Button>
              : undefined}
          />
        )}

        {empty && (
          <div id={listId} role="listbox" aria-label={tr('newTab.results')} className={`flex flex-col gap-4 ${over ? 'px-4 pt-4' : 'mt-5'}`} data-testid="new-tab-empty">
            {resume.length > 0 && (
              <div role="group" aria-label={tr('newTab.resume')} data-testid="new-tab-resume">
                <p className={heading}>{projectName ? tr('newTab.resumeIn', { project: projectName }) : tr('newTab.resume')}</p>
                {resume.map(({ key, row }) => (row ? option(row) : <NewTabSpace key={key} lines={key === 'board-waiting' ? 1 : 2} />))}
              </div>
            )}
            {create.length > 0 && (
              <div role="group" aria-label={tr('newTab.create')} data-testid="new-tab-create">
                <p className={heading}>{tr('newTab.create')}</p>
                <div className={`grid grid-cols-2 gap-1.5 ${across === 5 ? '@xl/newtab:grid-cols-5' : across === 3 ? '@xl/newtab:grid-cols-3' : '@xl/newtab:grid-cols-4'}`}>
                  {create.map((item) => (
                    <div
                      key={item.key}
                      ref={item.id === 'agent' ? agentBox : undefined}
                      id={optionId(item.key)}
                      role="option"
                      aria-haspopup={item.id === 'agent' ? 'menu' : undefined}
                      aria-selected={item.key === activeKey}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={item.run}
                      data-testid={`new-tab-create-${item.id}`}
                      className={`flex h-11 cursor-default items-center gap-2 rounded border px-3 text-compact text-app-text transition-colors hover:bg-app-hover ${create.length % 2 ? 'last:col-span-2' : ''} ${wideEnd} ${item.key === activeKey ? 'border-primary bg-primary/10' : 'border-app-border'}`}
                    >
                      <span className="flex w-4 flex-shrink-0 justify-center text-app-text-secondary">{item.icon}</span>
                      <span className="line-clamp-2 min-w-0 flex-1 leading-tight">{item.label}</span>
                      {item.id === 'agent' && <ChevronDown size={12} className="flex-shrink-0 text-app-text-muted" aria-hidden="true" />}
                    </div>
                  ))}
                </div>
                {agentsOpen && <NewTabAgentMenu anchorRef={agentBox} items={agentItems} label={tr('newTab.create.agent')} onClose={() => { setAgentsOpen(false); focusField(); }} />}
              </div>
            )}
            {scripts.length > 0 && (
              <div role="group" aria-label={tr('newTab.run')} data-testid="new-tab-scripts">
                <p className={heading}>{tr('newTab.run')}</p>
                {scripts.map(option)}
              </div>
            )}
            {topSites.length > 0 && (
              <div role="group" aria-label={tr('newTab.sites')} data-testid="new-tab-sites">
                <p className={heading}>{tr('newTab.sites')}</p>
                <div className="flex gap-1.5">
                  {topSites.map(({ key, site, run }) => (
                    <div key={key} role="presentation" className={`group relative flex h-11 min-w-0 max-w-60 flex-1 items-center rounded border transition-colors hover:bg-app-hover ${key === activeKey ? 'border-primary bg-primary/10' : 'border-app-border'}`}>
                      <div
                        id={optionId(key)}
                        role="option"
                        aria-selected={key === activeKey}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={run}
                        title={site.title || site.url}
                        data-testid="new-tab-site"
                        data-kind="site"
                        data-value={site.url}
                        className="flex h-full min-w-0 flex-1 cursor-default items-center gap-2 px-2.5 text-compact text-app-text"
                      >
                        <span className="flex w-4 flex-shrink-0 justify-center"><BrowserFavicon url={site.url} faviconUrl={site.favicon} size={15} /></span>
                        {/* Whole, on two lines when it has to: a name cut short is another site. */}
                        <span className="min-w-0 flex-1 leading-tight [overflow-wrap:anywhere]">{site.host.split('.').map((part, i) => <Fragment key={i}>{i > 0 && <>.<wbr /></>}{part}</Fragment>)}</span>
                      </div>
                      <NewTabForget label={tr('newTab.forget', { host: site.host })} url={site.url} over onForget={() => forget(site.url)} />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
