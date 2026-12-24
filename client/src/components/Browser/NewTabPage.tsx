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
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AppWindow, Bot, ChevronDown, Clock, FilePlus, FileText, Folder, Globe, History, MessageSquare, MessageSquarePlus, Play, Search,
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
  mergeLateRows, newFileCandidates, newTabCandidates, scriptCommand, slugNewTabNoteName, webOnlyRows,
  type NewTabCandidate,
} from '../../lib/newtabClassify';
import '../../lib/newTabLauncher';
import { launchNewTab, type NewTabSeat, type NewTabTarget, type PastedImage } from '../../lib/newTabLaunch';
import { ApiError, filesApi } from '../../lib/api';
import { familyLabelForPath } from '../../lib/boardProjectsStore';
import { resolveEffectiveProvider } from '../../lib/effortTiers';
import { catalogModelLabel } from '../../lib/modelLabel';
import { openHome } from '../../lib/openHome';
import { MOD } from '../../lib/shortcutLabel';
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
import { NEW_TAB_PLACES, noteProjectFile, useNewTabIndex, type NewTabPlaceId } from '../../hooks/useNewTabIndex';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { useT } from '../../hooks/useT';

addCatalogue('it', NEW_TAB_IT);
addCatalogue('en', NEW_TAB_EN);

const ICON = 16;
/** The sites are one line: as many as the pane has room for, a readable name each. */
const SITES_MAX = 6;
const SITE_MIN_PX = 120;
const RESUME_MAX = 4;
const SCRIPTS_MAX = 3;
/** One box for all of them: five side by side weigh more than the field. */
const TERMINAL_AGENTS: ReadonlySet<string> = new Set(TERMINAL_AGENT_TYPES.filter((a) => a !== 'shell'));
/** The scripts a person starts by hand, when a project declares fifty. */
const USUAL_SCRIPTS = ['dev', 'start', 'test', 'build'];
/** Esc empties a text this short, and undo brings it back; a longer one stays. */
const ESCAPE_CLEARS_MAX = 120;

type Asked = 'web' | 'file' | null;

interface NewTabPageProps {
  onNavigate: (url: string) => void;
  projectPath?: string;
  /** The tab, when it can become something other than a page. */
  seat?: NewTabSeat;
  /** On screen: a hidden pane must not take the caret. */
  active?: boolean;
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

export function NewTabPage({ onNavigate, projectPath: ownProject, seat, active = true, focusRequest = 0 }: NewTabPageProps) {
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
  const [asked, setAsked] = useState<Asked>(null);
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
  const lit = useBoardAttention(projectPath).count;
  // The count kept on the device until the board has answered.
  const waitingCards = useBoardWorkCounts(projectPath, lit).find((c) => c.kind === 'needsYou')?.n ?? 0;
  const sites = useSyncExternalStore(subscribeSites, sitesSnapshot, sitesSnapshot);
  const [siteRoom, setSiteRoom] = useState(SITES_MAX);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const agentBox = useRef<HTMLDivElement>(null);
  const { snapshot } = useProvidersSnapshot();
  const projectName = projectPath ? familyLabelForPath(projectPath) : undefined;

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

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const fit = () => setSiteRoom(Math.max(2, Math.min(SITES_MAX, Math.floor(Math.min(el.clientWidth, 712) / SITE_MIN_PX))));
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  // A long text has room: the field grows up to half of the pane, then scrolls.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = Math.max(120, (rootRef.current?.clientHeight ?? 0) / 2);
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [text]);

  // ── What the text can become ──────────────────────────────────────────────

  const hasImages = images.length > 0;
  const fresh = useMemo(() => {
    if (asked === 'web') return webOnlyRows(text, index);
    if (asked === 'file') return newFileCandidates(text, index);
    return newTabCandidates(text, index, { images: hasImages });
  }, [text, index, hasImages, asked]);
  // The rows of one text only grow: a list that lands late (files, scripts, a
  // chat renamed meanwhile) goes below what is already under the fingers.
  const sameText = `${asked ?? ''}\n${hasImages}\n${projectPath ?? ''}\n${text}`;
  const [shown, setShown] = useState({ on: sameText, from: fresh, rows: fresh });
  let candidates = shown.rows;
  if (shown.on !== sameText || shown.from !== fresh) {
    candidates = shown.on === sameText ? mergeLateRows(shown.rows, fresh) : fresh;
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
          run: () => goTo(() => emit('topics:open-topic', { topicId: c.topicId, mode: 'permanent', reveal: true })),
        };
      }
      case 'project':
        return { ...base, icon: <Folder size={ICON} />, verb: tr('newTab.projectOpen.verb'), text: c.name, value: c.path, run: () => goTo(() => emit('topics:open-project', { projectPath: c.path })) };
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
        return {
          ...base, icon: <FileText size={ICON} />, verb: tr('newTab.file.verb'), text: c.path.slice(c.path.lastIndexOf('/') + 1), value: c.path,
          detail: folder ? tr('newTab.file.in', { project: projectName ?? '', folder }) : tr('newTab.file.root', { project: projectName ?? '' }),
          run: () => { if (projectPath) launch({ kind: 'file', projectPath, path: `${projectPath}/${c.path}` }); },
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

  const askFor = (what: Asked) => { setAsked(what); focusField(); };
  const addable = !empty || !canConvert ? [] : buildAddMenuItems({
    scope: projectPath ? 'project' : 'standalone',
    onNewChat: () => launch({ kind: 'chat', projectPath }),
    onAddPane: (type, sub) => {
      if (type === 'browser') askFor('web');
      else if (type === 'terminal') startAgent(normalizeTerminalAgent(sub));
      else if (projectPath) launch({ kind: 'view', projectPath, type });
      else if (isUtilityPanelType(type)) goTo(() => emit('topics:open-utility', { type }));
    },
    onProjectPicker: () => goTo(() => emit('topics:open-project-picker', {})),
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
    // One agent needs no menu: the box is that agent.
    ...(agentItems.length === 1 ? agentItems.map(boxOf)
      : agentItems.length > 1 ? [{ key: 'create:agent', id: 'agent', label: tr('newTab.create.agent'), icon: <Bot size={15} />, run: () => setAgentsOpen(true) }]
        // This machine has not answered yet: the box waits in its place, inert.
        : agents === null && addable.length > 0 ? [{ key: 'create:agent', id: 'agent', label: tr('newTab.create.agent'), icon: <Bot size={15} />, run: () => {} }] : []),
  ];

  const scripts: NewTabRow[] = !empty || !canConvert ? [] : [...index.sources.scripts]
    .map((s, i) => ({ s, rank: USUAL_SCRIPTS.includes(s.name) ? USUAL_SCRIPTS.indexOf(s.name) : USUAL_SCRIPTS.length + i }))
    .sort((a, b) => a.rank - b.rank).slice(0, SCRIPTS_MAX)
    .map(({ s }) => ({ key: `script:${s.name}`, kind: 'run', value: scriptCommand(s), icon: <Play size={ICON} />, text: s.name, mono: true, run: () => launch({ kind: 'terminal', projectPath, agent: 'shell', command: scriptCommand(s), title: s.name }) }));

  // ── The keyboard ──────────────────────────────────────────────────────────

  const rows = candidates.map(wording);
  /** Everything the arrows walk, top to bottom as it is drawn. */
  const choices: { key: string; run: () => void }[] = empty ? [...resume.flatMap(({ row }) => (row ? [row] : [])), ...create, ...scripts, ...topSites] : rows;
  const chosen = picked?.on === sameText ? choices.findIndex((c) => c.key === picked.key) : -1;
  // With a text the first row is already chosen; on the empty page nothing is,
  // and Enter there opens an empty chat.
  const activeAt = chosen >= 0 ? chosen : empty ? -1 : 0;
  const activeKey = choices[activeAt]?.key;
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

  const placeholder = tr(asked === 'web' ? 'newTab.placeholder.web' : asked === 'file' ? 'newTab.placeholder.file' : 'newTab.placeholder');
  const looksLikeCommand = candidates[0]?.kind === 'run';
  const option = (row: NewTabRow) => (
    <NewTabOption key={row.key} id={optionId(row.key)} row={row} active={row.key === activeKey} enterLabel={tr('newTab.enter')} modLabel={MOD} forgetLabel={tr('newTab.forget', { host: siteKeyOf(row.value) })} onHover={() => pick(row.key)} />
  );
  const heading = 'mb-1.5 text-compact font-semibold text-app-text-secondary';

  return (
    <div ref={rootRef} className="@container/newtab relative min-h-0 flex-1 overflow-auto bg-app-bg" data-testid="browser-new-tab" onPaste={onPaste} aria-busy={busy}>
      <div className="mx-auto w-full max-w-178 px-3 pb-8 pt-3 @xl/newtab:px-4 @xl/newtab:pt-28">
        <div className="overflow-hidden rounded-lg border border-app-border bg-surface shadow-lg max-md:bg-app-input">
          <div className="flex min-h-13 items-start gap-2.5 px-3.5 py-2">
            <Search size={17} className="mt-2.5 flex-shrink-0 text-app-text-muted coarse:mt-3.5" aria-hidden="true" />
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
              className={`min-w-0 flex-1 resize-none bg-transparent py-1.5 text-title font-normal leading-6 text-app-text outline-none placeholder:text-app-placeholder coarse:py-2.5 ${looksLikeCommand ? 'font-mono' : ''}`}
            />
            {canConvert && (
              <div className="mt-1 flex-shrink-0 coarse:mt-0">
                <NewTabProject projects={projects} value={projectPath} onChange={setProjectPath} onClosed={focusField} />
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
          {!empty && rows.length > 0 && (
            <div id={listId} role="listbox" aria-label={tr('newTab.results')} className="border-t border-app-border p-1.5" data-testid="new-tab-rows">
              {rows.map(option)}
            </div>
          )}
          {!empty && rows.length > 2 && canConvert && (
            <div className="flex flex-wrap gap-4 border-t border-app-border bg-elevated px-3.5 py-2 text-mini text-app-text-muted @max-xl/newtab:hidden" aria-hidden="true">
              <span className="flex items-center gap-1.5"><KeyHint>↑</KeyHint><KeyHint>↓</KeyHint>{tr('newTab.hint.move')}</span>
              <span className="flex items-center gap-1.5"><KeyHint>{MOD}</KeyHint><KeyHint>{tr('newTab.enter')}</KeyHint>{tr('newTab.hint.chat')}</span>
              <span className="flex items-center gap-1.5"><KeyHint>{tr('newTab.escape')}</KeyHint>{tr('newTab.hint.back')}</span>
            </div>
          )}
        </div>
        <p className="sr-only" role="status">
          {!empty && rows.length > 0 ? tr(rows.length === 1 ? 'newTab.count.one' : 'newTab.count', { n: rows.length }) : ''}
        </p>

        {empty && (
          <div id={listId} role="listbox" aria-label={tr('newTab.results')} className="mt-5 flex flex-col gap-4" data-testid="new-tab-empty">
            {resume.length > 0 && (
              <div role="group" aria-label={tr('newTab.resume')} data-testid="new-tab-resume">
                <p className={heading}>{projectName ? tr('newTab.resumeIn', { project: projectName }) : tr('newTab.resume')}</p>
                {resume.map(({ key, row }) => (row ? option(row) : <NewTabSpace key={key} lines={key === 'board-waiting' ? 1 : 2} />))}
              </div>
            )}
            {create.length > 0 && (
              <div role="group" aria-label={tr('newTab.create')} data-testid="new-tab-create">
                <p className={heading}>{tr('newTab.create')}</p>
                <div className="grid grid-cols-2 gap-1.5 @xl/newtab:grid-cols-4">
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
                      className={`flex h-11 cursor-default items-center gap-2 rounded border px-3 text-compact text-app-text transition-colors hover:bg-app-hover ${item.key === activeKey ? 'border-primary bg-primary/10' : 'border-app-border'}`}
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
                    <div key={key} role="presentation" className={`group relative flex h-11 min-w-0 max-w-48 flex-1 items-center rounded border transition-colors hover:bg-app-hover ${key === activeKey ? 'border-primary bg-primary/10' : 'border-app-border'}`}>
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
                        <span className="min-w-0 flex-1 truncate">{site.host}</span>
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
