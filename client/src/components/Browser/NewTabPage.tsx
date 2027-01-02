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
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  AppWindow, Bot, Clock, FilePlus, FileText, Folder, FolderOpen, FolderPlus, FolderTree, Globe, History, MessageSquare, MessageSquarePlus, Play,
  SquareKanban, SquareTerminal, TextSearch, X,
} from 'lucide-react';
import { BrowserFavicon } from './BrowserFavicon';
import { NewTabKeys } from './NewTabKeys';
import { NewTabOption, NewTabSpace, type NewTabRow } from './NewTabRows';
import { NewTabFrame } from './NewTabFrame';
import { NewTabProject } from './NewTabProject';
import { NewTabWho } from './NewTabWho';
import { useWhoAnswers } from '../../hooks/useWhoAnswers';
import { picksOf, type WhoAnswers } from '../../lib/composerMemory';
import { openPopoverCount } from '../../lib/popoverRegistry';
import { AddMenuIcon } from '../Shared/AddMenuIcon';
import { buildAddMenuItems, type AddMenuItem } from '../Shared/addMenuItems';
import { useToast } from '../Shared/Toast';
import { webSearchUrl } from '../../lib/browserNavUrl';
import {
  mergeLateRows, newFileCandidates, newTabCandidates, openFileCandidates, projectRows, scriptCommand, slugNewTabNoteName,
  webOnlyRows, wideResults, type NewTabCandidate, type WideGroupId,
} from '../../lib/newtabClassify';
import '../../lib/newTabLauncher';
import { launchNewTab, type NewTabSeat, type NewTabTarget } from '../../lib/newTabLaunch';
import { writeNewTabFile } from './newTabMakeFile';
import { boardApi } from '../../lib/board';
import { addBoardProject, familyLabelForPath, useNewProjectDir } from '../../lib/boardProjectsStore';
import { revealSidebarFolder } from '../../lib/sidebarFoldersStore';
import { isDesktop } from '../../lib/shell';
import { openHome } from '../../lib/openHome';
import { MOD, shortcut } from '../../lib/shortcutLabel';
import { useClosedTabs } from '../../state/pane/adapters';
import { normalizeTerminalAgent, TERMINAL_AGENT_LABELS } from '../../lib/terminalAgents';
import { TERMINAL_AGENT_TYPES, type TerminalAgentType } from '../../../../shared/terminal-session-types';
import { useBoardWorkCounts } from '../Layout/BoardTabCounts';
import { agentPagesHidden, forgetSite, rankSites, siteKeyOf, sitesSnapshot, subscribeSites } from '../../state/browserSiteHistory';
import { openSeenPage } from '../../lib/openSeenPage';
import { addCatalogue } from '../../lib/i18n';
import NEW_TAB_IT from '../../lib/i18n-new-tab-it';
import NEW_TAB_EN from '../../lib/i18n-new-tab-en';
import { isComposingKey } from '../../lib/isComposingKey';
import {
  dropDraft, forgetLeft, isEditable, keepImages, keepProject, keepText, keptImages, keptProject, keptText, leftForPage, noteCleared, picturesOf, readImage, takeCleared, type PastedImage,
} from '../../lib/newTabDraft';
import { NewTabAgentMenu } from './NewTabAgentMenu';
import { timeAgo } from '../../lib/timeAgo';
import { closeTabSheet, isWritingAddress } from '../../state/tabSheet';
import { isUtilityPanelType } from '../../state/pane/adapters/utilityPanelId';
import { usePaneStore } from '../../state/pane/store';
import { historyCandidates, NEW_TAB_PLACES, noteProjectFile, useFileRoots, useNewTabIndex, type NewTabPlaceId } from '../../hooks/useNewTabIndex';
import { useFieldActions } from '../../hooks/useFieldActions';
import { useMessageSearch } from '../../hooks/useMessageSearch';
import { useMobile } from '../../hooks/useMobile';
import { useTopics } from '../../contexts/TopicsContext';
import { useArchive } from '../../state/topicNeeds';
import { useEnterThatWaits } from './useEnterThatWaits';
import { requestScrollToMessage } from '../../state/scrollToMessage';
import { readableAnswers } from '../../../../shared/open-questions';
import { openTopicFromPalette, prefetchTopicTail } from '../Shared/paletteOpenTopic';
import { keepOrder, rankOf } from '../Shared/paletteStableOrder';
import { HistoryFilters, type HistoryFiltersValue } from '../Shared/HistoryFilters';
import { EmptyState } from '../Shared/EmptyState';
import { Button } from '../../ui/primitives/Button';
import { useFieldHeight } from '../../hooks/useFieldHeight';
import { useT } from '../../hooks/useT';

addCatalogue('it', NEW_TAB_IT);
addCatalogue('en', NEW_TAB_EN);

const ICON = 16;
const SITES_MAX = 3;
/** Choices of one or two words, side by side. */
const WORDS = 'grid grid-cols-2 gap-x-1.5 @xl/newtab:grid-cols-3';
/** The same three columns, but a name that does not fit takes the room it needs, or a line of
 *  its own: cut short it is another site. Narrow, one a line. */
const NAMES = 'flex flex-wrap gap-x-1.5 *:basis-full @xl/newtab:*:min-w-max @xl/newtab:*:basis-[calc(33.333%-0.25rem)]';
const RESUME_MAX = 4;
const SCRIPTS_MAX = 3;
/** One box for all of them: five side by side weigh more than the field. */
const TERMINAL_AGENTS: ReadonlySet<string> = new Set(TERMINAL_AGENT_TYPES.filter((a) => a !== 'shell'));
/** The scripts a person starts by hand, when a project declares fifty. */
const USUAL_SCRIPTS = ['dev', 'start', 'test', 'build'];
/** Of what can be opened, what makes something new; the rest are pages already there. */
const CREATES: ReadonlySet<string> = new Set(['new-chat', 'shell', 'browser']);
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
/** Short: at the end of a row the name beside it needs the room. */
const ago = (at: number) => timeAgo(at, undefined, undefined, 'short');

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

export function NewTabPage({ onNavigate, projectPath: ownProject, seat, active = true, over, focusRequest = 0 }: NewTabPageProps) {
  const tr = useT();
  const toast = useToast();
  const listId = useId();
  const seatId = seat?.paneId;
  // What was typed before this page was here (`NewTabWaiting`).
  const [waited] = useState(() => leftForPage(seatId));
  const [text, setTextState] = useState(() => waited?.text ?? keptText(seatId));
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
  // The closed chats are in the window only while somebody searches them.
  const archive = useArchive(!asked && (!!over || (active && !!text.trim())));
  const { isMobile } = useMobile();
  // The count kept on the device until the board has answered.
  const waitingCards = useBoardWorkCounts(projectPath).find((c) => c.kind === 'needsYou')?.n ?? 0;
  const sites = useSyncExternalStore(subscribeSites, sitesSnapshot, sitesSnapshot);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const agentBox = useRef<HTMLDivElement>(null);
  /** Who answers the chat born from here, and how hard: for that chat alone, never the usual one. */
  const [who, setWho] = useState<WhoAnswers>({});
  const answers = useWhoAnswers(who, projectPath);
  const openWho = useRef<(() => void) | null>(null);
  const openPicker = useRef<(() => void) | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const projectName = projectPath ? familyLabelForPath(projectPath) : undefined;
  const newProjectDir = useNewProjectDir(asked === 'projects');

  // ── The caret ─────────────────────────────────────────────────────────────

  const focusField = useCallback(() => inputRef.current?.focus({ preventScroll: true }), []);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    if (!active || typeof document === 'undefined') return;
    // Opening the tab asks for the caret. Coming back to it, or a native view
    // letting go of the keyboard, does not take it from a field in use.
    if ((mounted.current || waited?.elsewhere) && isEditable(document.activeElement)) return;
    // A page slow to answer shows this field in its place for a moment, and the
    // address already being written on its tab keeps the caret (TABSHEET-01).
    if (seatId && isWritingAddress(seatId)) return;
    const first = !mounted.current;
    mounted.current = true;
    focusField();
    if (first && waited) inputRef.current?.setSelectionRange(waited.start, waited.end, waited.direction);
  }, [active, focusRequest, focusField, waited, seatId]);

  // A long text has room, and so has a width that changed: measured in a pane
  // still being laid out, an empty field would stay tall.
  const grow = useFieldHeight(inputRef, rootRef, `${asked ?? ''}\n${text}`);
  // A new text starts from its first row, the chosen one. A chat updated meanwhile must not move what a finger scrolled.
  const isOver = !!over;
  useLayoutEffect(() => { if (isOver && listRef.current) listRef.current.scrollTop = 0; }, [isOver, text, asked, historyFilter]);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    grow();
    const watch = new ResizeObserver(grow);
    watch.observe(el);
    return () => watch.disconnect();
  }, [grow]);

  useLayoutEffect(() => {
    forgetLeft();
    if (waited && inputRef.current) inputRef.current.scrollTop = waited.scroll;
  }, [waited]);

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
  const sameText = `${asked ?? ''}\n${hasImages}\n${projectPath ?? ''}\n${historyFilter.kind ?? ''}${historyFilter.range}${agentPagesHidden()}\n${text}`;
  const [wideRank, setWideRank] = useState<{ on: string; rank: Map<string, number> | null }>({ on: '', rank: null });
  const [shown, setShown] = useState({ on: sameText, from: fresh, rows: fresh });
  let candidates = shown.rows;
  // Ranked again once the closed chats are in: the one called like the text goes first.
  const rankedOn = archive.pending ? `${sameText}\n…` : sameText;
  if (shown.on !== rankedOn || shown.from !== fresh) {
    candidates = shown.on === rankedOn ? mergeLateRows(shown.rows, fresh, asked ? Infinity : undefined) : fresh;
    setShown({ on: rankedOn, from: fresh, rows: candidates });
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
    // The one place every chat leaves from: what was chosen beside the field goes with it.
    void once(() => launchNewTab(target.kind === 'chat' ? { ...target, picks: picksOf(who, projectPath) } : target, seat));
  };
  const navigate = (url: string) => { closeTabSheet(); setText(''); dropDraft(seatId); onNavigate(url); };
  const openSeen = (url: string, agent?: string) => void openSeenPage({ url, agent }, { here: navigate, there: () => launch({ kind: 'close' }) });
  const emit = (name: string, detail: Record<string, unknown>) => window.dispatchEvent(new CustomEvent(name, { detail }));
  /** Goes to something already open or already there: this tab has no more to do. */
  const goTo = (go: () => void) => { go(); launch({ kind: 'close' }); };

  const ask = (row?: Extract<NewTabCandidate, { kind: 'ask' }>) => launch({
    kind: 'chat', projectPath, text: row?.text ?? text, images,
    filePath: row?.filePath && projectPath ? `${projectPath}/${row.filePath}` : undefined,
  });

  /** Writes a file of the project and becomes its editor. */
  const makeFile = (name: string, content?: string) => {
    if (!projectPath || !seat) return;
    const root = projectPath;
    closeTabSheet();
    void once(async () => {
      const path = await writeNewTabFile(root, name, content);
      if (path === null) { toast.error(tr('newTab.fileFailed')); return false; }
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
    act(() => openHome(place.home));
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

  const where = projectName ? tr('newTab.ask.inOnly', { project: projectName }) : undefined;
  /** The project of a thing, when it is not the one already written on the field. */
  const elsewhereIn = (path: string | undefined) => (path && path !== projectPath ? familyLabelForPath(path) : undefined);
  /** When a page was seen, and that an agent did: at the end of the row, which a phone never hides. */
  const seenAt = (at: number, agent: string | undefined) => (agent ? tr('newTab.seen.byAgent', { when: ago(at) }) : ago(at));

  const wording = (c: NewTabCandidate): NewTabRow => {
    const base = { key: c.key, kind: c.kind };
    switch (c.kind) {
      case 'ask': {
        const alone = candidates.length === 1 || c.text.length > 40;
        return {
          ...base, chat: true, enter: tr('newTab.does.ask'), icon: <MessageSquarePlus size={ICON} />, verb: tr('newTab.ask.verb'), value: c.text,
          text: c.about === 'page' ? tr('newTab.ask.page') : c.about === 'file' ? tr('newTab.ask.file') : c.about === 'command' ? tr('newTab.ask.command')
            : c.about === 'images' || alone ? tr('newTab.ask.text') : tr('newTab.ask.word', { text: c.text }),
          detail: c.about === 'file' ? tr('newTab.ask.fileAttached') : c.about === 'images' ? tr('newTab.ask.imageAttached') : where,
          run: () => ask(c),
        };
      }
      case 'slash':
        return { ...base, chat: true, enter: tr('newTab.does.slash'), icon: <MessageSquarePlus size={ICON} />, verb: tr('newTab.slash.verb'), text: tr('newTab.slash.text', { cmd: c.command }), detail: where, value: c.command, run: () => launch({ kind: 'chat', projectPath, draft: c.command }) };
      case 'chat': {
        const when = ago(c.at);
        return {
          ...base, enter: tr('newTab.does.openChat'), icon: <MessageSquare size={ICON} />, text: c.name, value: c.topicId, mark: text,
          detail: elsewhereIn(c.projectPath), aside: topics[c.topicId]?.archived ? tr('newTab.history.closed', { when }) : when,
          run: () => openChatAt(c.topicId),
          warm: () => { const t = topics[c.topicId]; if (t) prefetchTopicTail(t); },
        };
      }
      case 'project':
        return { ...base, enter: tr('newTab.does.openProject'), icon: <Folder size={ICON} />, aside: tr('newTab.kind.project'), mark: text, text: c.name, detail: c.folder ? tr('folders.in', { folder: c.folder }) : undefined, value: c.path, run: () => openProject(c.path) };
      case 'folder':
        return { ...base, enter: tr('folders.show'), icon: <FolderTree size={ICON} />, aside: tr('newTab.kind.folder'), mark: text, text: c.name, detail: c.inside ? tr('folders.in', { folder: c.inside }) : undefined, value: c.id, run: () => goTo(() => { void revealSidebarFolder(c.id); }) };
      case 'projects':
        return { ...base, enter: tr('newTab.does.lookProjects'), icon: <Folder size={ICON} />, keys: shortcut('P', { shift: true }), verb: tr('newTab.projects.verb'), text: tr('newTab.projects.text'), value: '', run: () => askFor('projects') };
      case 'create-project':
        return { ...base, enter: tr('newTab.does.create'), icon: <FolderPlus size={ICON} />, verb: tr('newTab.createProject.verb'), text: c.name, detail: newProjectDir ? tr('newTab.createProject.in', { dir: newProjectDir }) : undefined, value: c.name, run: () => makeProject(c.name) };
      case 'history-all':
        return { ...base, enter: tr('newTab.does.open'), icon: <History size={ICON} />, verb: tr('newTab.history.all.verb'), text: tr('newTab.history.all.text'), value: c.query, run: () => askFor('history', c.query) };
      case 'tab':
        return { ...base, enter: tr('newTab.does.goto'), icon: <AppWindow size={ICON} />, aside: tr('newTab.kind.tab'), mark: text, text: c.name, value: c.url, run: () => goTo(() => usePaneStore.getState().dispatch({ type: 'FOCUS_PANE', payload: { id: c.paneId } })) };
      case 'url':
        return {
          ...base, forget: c.at ? () => forget(c.url) : undefined, value: c.url, text: c.name, run: () => openSeen(c.url, c.agent),
          icon: c.favicon ? <BrowserFavicon url={c.url} faviconUrl={c.favicon} size={ICON} /> : c.at ? <History size={ICON} /> : <Globe size={ICON} />,
          enter: tr('newTab.does.openPage'), mark: text, detail: c.name.includes(siteKeyOf(c.url)) ? undefined : siteKeyOf(c.url), aside: c.at ? seenAt(c.at, c.agent) : tr('newTab.kind.page'),
        };
      case 'web':
        return { ...base, enter: tr('newTab.does.web'), icon: <Globe size={ICON} />, verb: tr('newTab.web.verb'), text: tr('newTab.quoted', { text: c.query }), value: c.query, run: () => navigate(webSearchUrl(c.query)) };
      case 'file': {
        const folder = c.path.includes('/') ? c.path.slice(0, c.path.lastIndexOf('/')) : '';
        const root = c.root ?? projectPath;
        return {
          ...base, enter: tr('newTab.does.openFile'), icon: <FileText size={ICON} />, text: c.path.slice(c.path.lastIndexOf('/') + 1), value: c.path, mark: text,
          detail: folder || tr('newTab.file.root'), aside: elsewhereIn(root) ?? tr('newTab.kind.file'),
          run: () => { if (root) launch({ kind: 'file', projectPath: root, path: `${root}/${c.path}` }); },
        };
      }
      case 'create-file':
        return { ...base, enter: tr('newTab.does.create'), icon: <FilePlus size={ICON} />, verb: tr('newTab.createFile.verb'), text: c.path, detail: tr('newTab.createFile.in', { project: projectName ?? '' }), value: c.path, run: () => makeFile(c.path) };
      case 'search-text':
        return { ...base, enter: tr('newTab.does.searchText'), icon: <TextSearch size={ICON} />, verb: tr('newTab.searchText.verb'), text: tr('newTab.searchText.text', { text: c.query }), detail: tr('newTab.createFile.in', { project: projectName ?? '' }), value: c.query, run: () => emit('topics:search-files', { projectPath, query: c.query }) };
      case 'run':
        return {
          ...base, enter: tr('newTab.does.run'), icon: <SquareTerminal size={ICON} />, verb: tr('newTab.run.verb'), text: tr('newTab.run.text'), value: c.command,
          detail: !projectName ? tr('newTab.run.home') : tr(c.script ? 'newTab.run.script' : 'newTab.run.in', { project: projectName }),
          run: () => launch({ kind: 'terminal', projectPath, agent: 'shell', command: c.command, title: c.script }),
        };
      case 'action': {
        const action = actions.find((a) => a.id === c.id);
        return { ...base, enter: tr('newTab.does.do'), icon: action?.icon, aside: tr('newTab.kind.action'), mark: text, text: action?.label ?? '', detail: action?.hint, value: c.id, run: () => { if (action) act(action.run); } };
      }
      case 'agent':
        return { ...base, enter: tr('newTab.does.run'), icon: <SquareTerminal size={ICON} />, verb: tr('newTab.agent.verb'), text: TERMINAL_AGENT_LABELS[normalizeTerminalAgent(c.agent)], detail: projectName ? tr('newTab.run.in', { project: projectName }) : tr('newTab.run.home'), value: c.agent, run: () => startAgent(normalizeTerminalAgent(c.agent)) };
      case 'place':
        return { ...base, enter: tr('newTab.does.open'), icon: <AppWindow size={ICON} />, aside: tr('newTab.kind.place'), mark: text, text: tr(NEW_TAB_PLACES[c.id as NewTabPlaceId].label), value: c.id, run: () => openPlace(c.id as NewTabPlaceId) };
      case 'history': {
        const { row } = c;
        return {
          ...base, value: row.id, text: row.label, mark: text, enter: tr(row.record ? 'newTab.does.reopen' : 'newTab.does.open'),
          icon: row.url ? <BrowserFavicon url={row.url} faviconUrl={row.favicon} size={ICON} /> : <Clock size={ICON} />,
          detail: row.detail, aside: row.record ? tr('newTab.history.closed', { when: ago(row.at) }) : seenAt(row.at, row.agent),
          keys: row.record && row.record.id === lastClosed?.id && row.record.closedAt === lastClosed.closedAt ? shortcut('T', { shift: true }) : undefined,
          forget: row.url && !row.record ? () => forget(row.url!) : undefined,
          run: () => { if (row.record) launch({ kind: 'reopen', record: row.record }); else if (row.url) openSeen(row.url, row.agent); },
        };
      }
      case 'note': {
        const name = `${slugNewTabNoteName(text.trim())}.md`;
        return { ...base, enter: tr('newTab.does.create'), icon: <FilePlus size={ICON} />, verb: tr('newTab.note.verb'), text: '', detail: tr('newTab.note.in', { name, project: projectName ?? '' }), value: name, run: () => makeFile(name, text.trim()) };
      }
    }
  };

  // ── The empty page: resume, create, run ───────────────────────────────────

  const empty = !text.trim() && !hasImages && !asked;
  // Drawn only when given a place: writing the time of a thousand chats took 300 ms (2026-12-25).
  const recent: { key: string; at: number; draw: () => NewTabRow }[] = !empty ? [] : [
    ...(canConvert ? index.sources.chats : [])
      .filter((c) => !projectPath || c.projectPath === projectPath)
      .map((c) => ({ key: `chat:${c.id}`, at: c.at, draw: () => ({ key: `chat:${c.id}`, kind: 'chat', value: c.id, icon: <MessageSquare size={ICON} />, text: c.name, enter: tr('newTab.does.openChat'), detail: elsewhereIn(c.projectPath), aside: ago(c.at), run: wording({ key: '', kind: 'chat', topicId: c.id, name: c.name, at: c.at }).run } as NewTabRow) })),
    ...index.sources.history
      // A page seen belongs to no project: inside one only its own tabs count.
      .filter((h) => (canConvert || !h.record) && !h.agent && h.paneType !== 'chat' && (!projectPath || !canConvert || h.record?.projectPath === projectPath))
      .map((h) => ({ key: `history:${h.id}`, at: h.at, draw: () => ({ ...wording({ key: `history:${h.id}`, kind: 'history', row: h }) }) })),
  ].sort((a, b) => b.at - a.at);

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
    ...given.recent.map((key) => ({ key, row: recent.find((r) => r.key === key)?.draw() ?? null })),
    ...(given.board ? [{ key: 'board-waiting', row: waitingCards > 0 ? { key: 'board-waiting', kind: 'board', value: String(waitingCards), icon: <SquareKanban size={ICON} />, text: tr(waitingCards === 1 ? 'newTab.resume.board.one' : 'newTab.resume.board', { n: waitingCards }), aside: tr('newTab.place.board'), enter: tr('newTab.does.board'), run: openBoard } : null }] : []),
    ...(given.file ? [{ key: 'latest-file', row: latest && projectPath ? { key: 'latest-file', kind: 'file', value: latest.path, icon: <FileText size={ICON} />, text: latest.path.slice(latest.path.lastIndexOf('/') + 1), detail: latest.path.includes('/') ? latest.path.slice(0, latest.path.lastIndexOf('/')) : undefined, aside: tr('newTab.resume.file', { when: ago(latest.at) }), enter: tr('newTab.does.openFile'), run: () => launch({ kind: 'file', projectPath, path: `${projectPath}/${latest.path}` }) } : null }] : []),
  ];
  const topSites: NewTabRow[] = !empty || !scriptsKnown ? [] : rankSites(sites, SITES_MAX).map((site) => ({
    key: `site:${site.host}`, testId: 'new-tab-site', kind: 'site', value: site.url, text: site.host, enter: tr('newTab.does.openPage'),
    icon: <BrowserFavicon url={site.url} faviconUrl={site.favicon} size={ICON} />,
    forget: () => forget(site.url), run: () => navigate(site.url),
  }));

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
  const rowOf = (item: AddMenuItem): NewTabRow => ({
    key: `create:${item.id}`, testId: `new-tab-create-${item.id}`, kind: 'create', value: item.id, text: named[item.id] ?? item.label, run: item.run,
    enter: tr(!CREATES.has(item.id) && !TERMINAL_AGENTS.has(item.id) ? 'newTab.does.open' : item.id === 'new-chat' ? 'newTab.does.chat' : item.id === 'browser' ? 'newTab.does.address' : 'newTab.does.create'),
    chat: item.id === 'new-chat',
    // In ink, not in the menu's colours: coloured glyphs in a column compete with the names.
    icon: <AddMenuIcon item={item.icon.kind === 'lucide' ? { ...item, icon: { ...item.icon, color: undefined } } : item} size={ICON} />,
  });
  const single = addable.filter((item) => !TERMINAL_AGENTS.has(item.id));
  const agentRow = (run: () => void): NewTabRow => ({ key: 'create:agent', testId: 'new-tab-create-agent', kind: 'create', value: 'agent', text: tr('newTab.create.agent'), icon: <Bot size={ICON} />, menu: true, enter: tr('newTab.does.agents'), run });
  const create: NewTabRow[] = [
    ...single.filter((item) => CREATES.has(item.id)).map(rowOf),
    ...(addable.length > 0 && projectPath ? [{ key: 'create:file', testId: 'new-tab-create-file', kind: 'create', value: 'file', text: tr('newTab.create.file'), icon: <FilePlus size={ICON} />, enter: tr('newTab.does.name'), run: () => askFor('file') }] : []),
    // One agent needs no menu, unless it is Claude Code, whose row says how it starts.
    ...(agentItems.length === 1 && agentItems[0].id !== 'claude-code' ? agentItems.map(rowOf)
      : agentItems.length > 0 ? [agentRow(() => setAgentsOpen(true))]
        // This machine has not answered yet: the row waits in its place, inert.
        : agents === null && addable.length > 0 ? [agentRow(() => {})] : []),
    ...(addable.length > 0 ? [{ key: 'create:project', testId: 'new-tab-create-project', kind: 'create', value: 'project', text: tr('newTab.create.project'), icon: <FolderPlus size={ICON} />, keys: shortcut('P', { shift: true }), enter: tr('newTab.does.lookProjects'), run: () => askFor('projects') }] : []),
  ];
  /** What is already there and only opens: it creates nothing. */
  const toOpen = single.filter((item) => !CREATES.has(item.id)).map(rowOf);

  const scripts: NewTabRow[] = !empty || !canConvert ? [] : [...index.sources.scripts]
    .map((s, i) => ({ s, rank: USUAL_SCRIPTS.includes(s.name) ? USUAL_SCRIPTS.indexOf(s.name) : USUAL_SCRIPTS.length + i }))
    .sort((a, b) => a.rank - b.rank).slice(0, SCRIPTS_MAX)
    .map(({ s }) => ({ key: `script:${s.name}`, kind: 'run', value: scriptCommand(s), icon: <Play size={ICON} />, text: s.name, detail: USUAL_SCRIPTS.includes(s.name) ? tr(`newTab.script.${s.name}`) : s.detail, aside: scriptCommand(s), command: true, enter: tr('newTab.does.run'), run: () => launch({ kind: 'terminal', projectPath, agent: 'shell', command: scriptCommand(s), title: s.name }) }));

  // ── The keyboard ──────────────────────────────────────────────────────────

  const rows = candidates.map(wording);
  // The Mac's own folder panel, where the app has one: any folder is a project.
  if (asked === 'projects' && isDesktop) {
    rows.push({ key: 'project-folder', kind: 'project-folder', value: '', enter: tr('newTab.does.folder'), icon: <FolderOpen size={ICON} />, verb: tr('newTab.projectFolder.verb'), text: tr('newTab.projectFolder.text'), run: () => goTo(() => emit('topics:open-project-picker', {})) });
  }
  const inShort = new Set(candidates.map((c) => c.key));
  const wide = over && !asked && !hasImages ? wideResults(text, index, inShort).map((g) => ({ id: g.id, rows: keepOrder(g.rows.map((c) => ({ id: c.key, c })), wideRank.on === rankedOn ? wideRank.rank : null).map(({ c }) => ({ ...wording(c), mark: text })) })) : [];
  // A chat that moves while the text stays the same (a turn that ends) must not
  // move under the eyes: the first order given to a text is kept.
  if (wideRank.on !== rankedOn && over) setWideRank({ on: rankedOn, rank: rankOf(wide.flatMap((g) => g.rows.map((r) => ({ id: r.key })))) });
  const said: NewTabRow[] = messages.hits.map((hit, i) => ({
    key: `message:${hit.sessionKey}:${hit.messageId ?? i}`, kind: 'message', value: hit.topicId!, icon: <MessageSquare size={ICON} />,
    text: readableAnswers(hit.content).slice(0, 160).replace(/\s+/g, ' '), mark: text, aside: hit.topicName ?? undefined, enter: tr('newTab.does.message'), verb: `${tr(hit.role === 'user' ? 'newTab.said.you' : 'newTab.said.agent')}:`,
    run: () => openChatAt(hit.topicId!, hit.messageId ?? undefined),
  }));
  /** Everything the arrows walk, top to bottom as it is drawn. */
  const choices: NewTabRow[] = empty ? [...resume.flatMap(({ row }) => (row ? [row] : [])), ...create, ...toOpen, ...scripts, ...topSites] : [...rows, ...wide.flatMap((g) => g.rows), ...said];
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

  const addPictures = (files: readonly File[]) => Promise.all(files.map(readImage)).then((read) => setImages((prev) => [...prev, ...read]));

  // The Enter pressed while this page was on its way, once, on what was pasted too.
  const [owed, setOwed] = useState(() => waited?.enter);
  const [reading, setReading] = useState(() => !!waited?.pictures.length);
  const taken = useRef(false);
  useEffect(() => {
    if (!waited?.pictures.length || taken.current) return;
    taken.current = true;
    void addPictures(waited.pictures).finally(() => setReading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pictures pasted before the mount are read once, a new render must not add them again
  }, []);
  const enterDone = useRef(false);
  useEffect(() => {
    if (!owed || reading || enterDone.current) return;
    enterDone.current = true;
    setOwed(undefined);
    if (owed === 'chat') ask(candidates.find((c) => c.kind === 'ask'));
    else submit();
  });

  const heldEnter = useEnterThatWaits(archive.pending, submit);
  const boxOf = (i: number) => document.getElementById(optionId(choices[i].key))?.getBoundingClientRect();
  /** The choice above or below, as they are drawn: short ones share a line, and
   *  up and down keep their column. Past the last line it starts again. */
  const lineAway = (step: 1 | -1): number => {
    const from = boxOf(activeAt);
    let i = (activeAt + step + choices.length) % choices.length;
    while (i !== activeAt && boxOf(i)?.top === from?.top) i = (i + step + choices.length) % choices.length;
    const line = boxOf(i)?.top;
    let best = i;
    for (let j = i; choices[j] && boxOf(j)?.top === line; j += step) {
      if (Math.abs((boxOf(j)?.left ?? 0) - (from?.left ?? 0)) < Math.abs((boxOf(best)?.left ?? 0) - (from?.left ?? 0))) best = j;
    }
    return best;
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
      if (archive.pending && chosen < 0 && choices[activeAt]?.kind === 'ask') heldEnter.hold();
      else submit();
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && choices.length > 0 && (!text.includes('\n') || chosen >= 0)) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = choices[activeAt < 0 ? (step > 0 ? 0 : choices.length - 1) : lineAway(step)];
      pick(next.key);
      document.getElementById(optionId(next.key))?.scrollIntoView({ block: 'nearest' });
    } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && empty && !text && activeAt >= 0) {
      const beside = activeAt + (e.key === 'ArrowRight' ? 1 : -1);
      if (!choices[beside] || boxOf(beside)?.top !== boxOf(activeAt)?.top) return;
      e.preventDefault();
      pick(choices[beside].key);
    } else if (e.key === 'Tab' && !e.shiftKey && canConvert) {
      // One key for the choice beside the row: who answers a chat, else the project.
      e.preventDefault();
      if (choices[activeAt]?.chat) openWho.current?.(); else openPicker.current?.();
    } else if (e.key === 'Backspace' && !text && asked) {
      e.preventDefault();
      setAsked(null);
    } else if (e.key === 'Escape') {
      // On a phone the caret stays here while the models are open: this Escape is theirs.
      if (over && openPopoverCount() > 0) return;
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
    const pictures = picturesOf(e.clipboardData);
    if (pictures.length === 0) return;
    e.preventDefault();
    void addPictures(pictures);
  };

  const placeholder = tr(asked ? PLACEHOLDER[asked] : 'newTab.placeholder');
  const filtered = historyFilter.kind !== undefined || historyFilter.range !== 'all';
  const looksLikeCommand = candidates[0]?.kind === 'run';
  /** One pill at a time: on the chosen row, or on the only one that starts a chat. */
  const whoOn = choices[activeAt]?.chat ? activeKey : choices.find((c) => c.chat)?.key;
  const option = (row: NewTabRow) => (
    <NewTabOption
      key={row.key} id={optionId(row.key)} row={row} active={row.key === activeKey} tall={isMobile} optionRef={row.key === 'create:agent' ? agentBox : undefined}
      forgetLabel={tr('newTab.forget', { host: siteKeyOf(row.value) })} onHover={() => pick(row.key)}
      who={canConvert && row.key === whoOn && <NewTabWho value={who} answers={answers} onChange={setWho} openRef={openWho} fieldRef={inputRef} tall={isMobile} />}
    />
  );
  const heading = 'flex h-7 items-end px-2 pb-1 text-mini font-semibold text-app-text-muted';
  /** Over the page the rows scroll under the field; in a tab they are its card. */
  const listed = !empty && rows.length > 0 && (
    <div role={over ? 'group' : 'listbox'} id={over ? undefined : listId} aria-label={tr('newTab.results')} className={over ? '' : 'border-t border-app-border p-1.5'} data-testid="new-tab-rows">
      {rows.map(option)}
    </div>
  );
  const group = (id: string, title: string, list: NewTabRow[]) => list.length > 0 && (
    <div key={id} role="group" aria-label={title} className="mt-1" data-testid={`new-tab-wide-${id}`}>
      <p className={heading}>{title}</p>
      {list.map(option)}
    </div>
  );
  /** A group of the empty page; short choices stand side by side, on the same row as any other. */
  const part = (id: string, title: string, list: ReactNode, side?: string) => (
    <div role="group" aria-label={title} data-testid={`new-tab-${id}`}>
      <p className={heading}>{title}</p>
      {side ? <div className={side}>{list}</div> : list}
    </div>
  );
  /** The line of keys: what Enter does on the row chosen, and the two other keys. */
  const chosenRow = choices[activeAt];
  const keys = canConvert || chosenRow ? (
    <NewTabKeys
      enter={chosenRow?.enter ?? (empty && canConvert ? tr('newTab.does.chat') : undefined)}
      more={!canConvert ? [] : [
        ...(!empty && !chosenRow?.chat ? [{ key: `${MOD} ${tr('newTab.enter')}`, does: tr('newTab.does.askInstead') }] : []),
        { key: 'Tab', does: tr(chosenRow?.chat ? 'newTab.does.who' : 'newTab.does.project') },
      ]}
    />
  ) : undefined;
  const nothing = !empty && asked !== 'file' && asked !== 'files' && choices.length === 0
    || (asked === 'files' && fileRoots.length > 0 && !!text.trim() && rows.length === 0 && fileRoots.every((r) => r.known));

  return (
    <NewTabFrame
      rootRef={rootRef}
      listRef={listRef}
      keys={keys}
      testId="browser-new-tab"
      busy={busy}
      over={!!over}
      tall={isMobile}
      onPaste={onPaste}
      mono={looksLikeCommand}
      field={{
        ref: inputRef,
        value: text,
        onChange: (e) => { heldEnter.takeBack(); setText(e.target.value); },
        onKeyDown,
        placeholder,
        'aria-label': placeholder,
        ...(canConvert && { 'data-own-tab': '' }),
        'aria-expanded': choices.length > 0,
        'aria-controls': listId,
        'aria-activedescendant': activeKey ? optionId(activeKey) : undefined,
      }}
      project={canConvert && <NewTabProject tall={isMobile} projects={projects} value={projectPath} onChange={setProjectPath} onClosed={focusField} openRef={openPicker} />}
      box={
        <>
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
          {archive.slow && !empty && <p role="status" className="px-3.5 pb-2 text-mini text-app-text-muted" data-testid="new-tab-archive-wait">{tr('newTab.archiveWait')}</p>}
        </>
      }
    >
        <p className="sr-only" role="status">
          {!empty && choices.length > 0 ? tr(choices.length === 1 ? 'newTab.count.one' : 'newTab.count', { n: choices.length }) : ''}
        </p>

        {over && !empty && (
          <div id={listId} role="listbox" aria-label={tr('newTab.results')} className="px-1.5 pt-1.5">
            {asked === 'history' && <p className={`${heading} gap-1`}>{tr('palette.history')} <span data-testid="palette-history-count" className="font-normal">{rows.length}</span></p>}
            {listed}
            {wide.map((g) => group(g.id, tr(WIDE_TITLE[g.id]), g.rows))}
            {group('messages', tr('palette.section.messages'), said)}
            {!asked && !hasImages && wide.length === 0 && said.length === 0 && !archive.pending && !messages.loading && !messages.failed && rows.every((row) => row.verb) && (
              <p className="px-2 pt-3 text-compact text-app-text-muted" data-testid="new-tab-no-match">{tr('newTab.noMatch')}</p>
            )}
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
          <div id={listId} role="listbox" aria-label={tr('newTab.results')} className={`flex flex-col gap-1 px-1.5 ${over ? '' : 'mt-2'}`} data-testid="new-tab-empty">
            {resume.length > 0 && part('resume', tr('newTab.resume'), resume.map(({ key, row }) => (row ? option(row) : <NewTabSpace key={key} tall={isMobile} />)))}
            {create.length > 0 && part('create', tr('newTab.create'), create.map(option), WORDS)}
            {agentsOpen && <NewTabAgentMenu anchorRef={agentBox} items={agentItems} label={tr('newTab.create.agent')} onClose={() => { setAgentsOpen(false); focusField(); }} />}
            {toOpen.length > 0 && part('goto', tr('newTab.goto'), toOpen.map(option), WORDS)}
            {scripts.length > 0 && part('scripts', tr('newTab.run'), scripts.map(option))}
            {topSites.length > 0 && part('sites', tr('newTab.sites'), topSites.map(option), NAMES)}
          </div>
        )}
    </NewTabFrame>
  );
}
