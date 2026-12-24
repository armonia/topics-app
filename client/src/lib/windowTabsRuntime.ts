/**
 * Tabs across windows: drag out, drop on another window, click on one that is
 * elsewhere, close and restart (WINDOW-01..05). The rules are in
 * `lib/windowTabs.ts`, the pointer is read by the shell (`window_tear_off.rs`).
 *
 * Its own chunk, asked for by `useWindowTabs` in the desktop app only: a browser
 * or a phone has no windows to move a tab to, and would download it for nothing.
 */
import type { Topic } from '../types';
import { usePaneStore } from '../state/pane/store';
import { isLiveSpaceId, resolvePaneSpace } from '../state/pane/reducers/spaces';
import { DEFAULT_SPACE_ID, type Pane } from '../state/pane/types';
import { spaceWindowsNow } from '../state/windowPresence';
import { createPaneId, getProjectPathFromPaneId, isDraftPaneId } from '../state/pane/adapters/paneConfig';
import { asStray, findProjectPane, releaseStray } from './projectPanes';
import { isStrayProjectPane } from './strayPanes';
import { bringPaneIntoSpace, movePaneToSpace } from '../components/Layout/spaceHelpers';
import { clearPanelGridStorage } from '../components/Layout/usePanelGridPersistence';
import { DND_TYPES } from './dndTypes';
import { draggedPaneId, onPaneDragStart } from './dragPayload';
import { addCatalogue } from './i18n';
import WINDOWS_IT from './i18n-windows-it';
import WINDOWS_EN from './i18n-windows-en';
import { createWindowSpaceId, letGoOfRow, showPaneInWindow, windowHolding } from './moveTab';
import { popOutSpace } from './popOutSpace';
import { beginNativeViewMovesToAnotherWindow, carryNativeViews } from './shell/nativeBrowserViews';
import { isTauri, isTauriMac } from './shell/index';
import { currentWindowLabel, tauriInvoke } from './shell/tauri';
import { spaceWindowId } from './windowRole';
import { GO_TO_PANE_EVENT, SHOW_PANE_EVENT, TEAR_OFF_EVENT, isWindowSpace, type ShowPaneDetail, type TearOffDetail } from './windowTabs';

interface DragOutcome { kind: 'inside' | 'window' | 'outside' | 'cancelled' | 'unsupported'; label?: string; x: number; y: number }
interface SavedFrame { x: number; y: number; w: number; h: number }

export interface WindowTabsArgs {
  isDetached: boolean;
  ready: boolean;
  topicsRef: { current: Record<string, Topic> };
  opensAsProjectPane: (topic: Topic | undefined | null) => boolean;
  /** A click on a chat in this window. */
  handleTopicClick: (topicId: string) => void;
  handleProjectClick: (projectPath: string) => void;
  openPanel: (topicId: string, how: 'permanent') => void;
  releaseFocusIntents: () => void;
  setFocusedPanelId: (paneId: string) => void;
  workspaceProjectsRef: { current: Iterable<string> };
  /** Did this window show a tab before this chunk came? */
  hadTabs: { current: boolean };
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface WindowTabs {
  /** For a click: `true` when another window took it. */
  goElsewhere: (id: string, otherwise: () => void) => boolean;
  /** The windows of the last run open again. Once, when the tabs are known. */
  restore: () => void;
  stop: () => void;
}

addCatalogue('it', WINDOWS_IT);
addCatalogue('en', WINDOWS_EN);

let restored = false;

/** A restarted app gives the windows of another computer this long to announce
 *  themselves before their tabs are brought back here. */
const HOMELESS_GRACE_MS = 10_000;
const FALLBACK_LABEL = 'main';

/** A project names its inner chat `chat:<topic>`, everything else uses the topic. */
const plainId = (paneId: string) => (paneId.startsWith('chat:') ? paneId.slice('chat:'.length) : paneId);

const membersOf = (spaceId: string): string[] => {
  const s = usePaneStore.getState();
  return (s.groups['group:default']?.paneIds ?? []).filter((id) => resolvePaneSpace(s.panes[id], s.spaces) === spaceId);
};

export function startWindowTabs(latest: { current: WindowTabsArgs & { tr: Translate } }, isDetached: boolean): WindowTabs {
  const stops: (() => void)[] = [];
  const listen = <E extends Event>(name: string, heard: (e: E) => void, capture = false) => {
    window.addEventListener(name, heard as EventListener, capture);
    stops.push(() => window.removeEventListener(name, heard as EventListener, capture));
  };

  /** Show a tab in THIS window, whatever its kind. */
  const showHere = (paneId: string) => {
    const now = latest.current;
    if (!usePaneStore.getState().panes[paneId]) { now.handleTopicClick(paneId); return; }
    now.releaseFocusIntents();
    usePaneStore.getState().dispatch({ type: 'FOCUS_PANE', payload: { id: paneId } });
    now.setFocusedPanelId(paneId);
  };
  /** Open a chat the ordinary way: a project's chat goes back into its project. */
  const openTopic = (topicId: string) => latest.current.openPanel(topicId, 'permanent');
  const knownProjects = () => new Set([
    ...Object.values(latest.current.topicsRef.current).flatMap((t) => (t.projectPath ? [t.projectPath] : [])),
    ...latest.current.workspaceProjectsRef.current,
  ]);

  /** The window that shows this tab, a project's chat included. */
  const holderOf = (id: string): { label: string; paneId: string } | null => {
    if (!isTauri || isDetached) return null;
    const s = usePaneStore.getState();
    const at = { panes: s.panes, spaces: s.spaces, ownSpace: spaceWindowId(), spaceWindows: spaceWindowsNow() };
    if (s.panes[id]) {
      const label = windowHolding(id, at);
      return label ? { label, paneId: id } : null;
    }
    const topic = latest.current.topicsRef.current[id];
    if (!topic?.projectPath || !latest.current.opensAsProjectPane(topic)) return null;
    const label = windowHolding(createPaneId('project', topic.projectPath), at);
    // The chat, not its project: over there it selects it inside the project.
    return label ? { label, paneId: id } : null;
  };

  /** The project a tab belongs to, chat or not. */
  const projectOf = (id: string): string | null => {
    const topic = latest.current.topicsRef.current[id];
    if (topic) return latest.current.opensAsProjectPane(topic) ? topic.projectPath ?? null : null;
    const pane = usePaneStore.getState().panes[id] ?? findProjectPane(id, knownProjects());
    return pane && isStrayProjectPane(pane) ? pane.projectPath : null;
  };

  /** A tab of a project has a place in the project or in a torn-off window. Any
   *  other window would hand it back to the project at once. */
  const canLandOn = (label: string, id: string): boolean => {
    const project = projectOf(id);
    if (!project) return true;
    const elsewhere = spaceWindowsNow();
    if (isWindowSpace([...elsewhere].find(([, l]) => l === label)?.[0])) return true;
    if (label !== FALLBACK_LABEL) return false;
    const s = usePaneStore.getState();
    const home = s.panes[createPaneId('project', project)];
    if (!home) return true;
    const space = resolvePaneSpace(home, s.spaces);
    return space !== spaceWindowId() && !elsewhere.has(space);
  };

  /** Bring a project forward here, so that it takes back the tabs that are its
   *  own (`useProjectLayout`). Not when it lives in another window: that one
   *  does it. */
  const openHome = (projects: Iterable<string>) => {
    for (const path of new Set(projects)) {
      if (!holderOf(createPaneId('project', path))) latest.current.handleProjectClick(path);
    }
  };

  /** The torn-off group is over: its tabs go back to the main window. */
  const bringHome = (spaceId: string) => {
    const s = usePaneStore.getState();
    if (!isLiveSpaceId(spaceId, s.spaces)) return;
    const { topicsRef, opensAsProjectPane } = latest.current;
    const members = membersOf(spaceId);
    const toProject = members.filter((id) => opensAsProjectPane(topicsRef.current[id]));
    const strays = members.map((id) => s.panes[id]).filter(isStrayProjectPane).map((p) => p.projectPath);
    s.dispatch({ type: 'SPACE_DELETE', payload: { id: spaceId } });
    clearPanelGridStorage(spaceId);
    openHome(strays);
    for (const id of toProject) {
      releaseStray(id);
      openTopic(id);
    }
  };

  /** For a click: `true` when another window took it. If that window is gone,
   *  the tab is opened here by `otherwise`. */
  const goElsewhere = (id: string, otherwise: () => void): boolean => {
    const holder = holderOf(id);
    if (!holder) return false;
    void showPaneInWindow(holder.label, holder.paneId).then((shown) => {
      if (shown) return;
      const s = usePaneStore.getState();
      const space = resolvePaneSpace(s.panes[id], s.spaces);
      if (isWindowSpace(space)) bringHome(space);
      otherwise();
    });
    return true;
  };

  const tearOff = async (paneIds: string[], at?: { x: number; y: number }) => {
    const { topicsRef, opensAsProjectPane } = latest.current;
    const store = usePaneStore.getState();
    // A tab inside a project has no pane in the store yet: this is what it
    // will be there. A draft exists in this window only, and stays.
    const incoming = new Map<string, Pane>();
    const ids = paneIds.map(plainId).filter((id) => {
      if (isDraftPaneId(id)) return false;
      if (store.panes[id]) return true;
      const topic = topicsRef.current[id];
      const pane = opensAsProjectPane(topic)
        ? asStray({ id, type: 'chat', title: topic?.name ?? '' }, topic!.projectPath!)
        : findProjectPane(id, knownProjects()) as Pane | null;
      if (pane) incoming.set(id, pane);
      return !!pane;
    });
    if (ids.length === 0) return;
    const own = spaceWindowId();
    // The only tab of its window is already in a window of its own.
    if (isWindowSpace(own) && membersOf(own!).every((id) => ids.includes(id))) return;
    const from = new Map(ids.filter((id) => !incoming.has(id)).map((id) => [id, resolvePaneSpace(store.panes[id], store.spaces)]));
    const spaceId = createWindowSpaceId();
    const first = ids[0]!;
    store.dispatch({ type: 'SPACE_UPSERT', payload: { space: { id: spaceId, name: topicsRef.current[first]?.name ?? (incoming.get(first) ?? store.panes[first])?.title ?? '' } } });
    for (const id of ids) {
      const pane = incoming.get(id);
      if (pane) store.dispatch({ type: 'OPEN_PANE', payload: { ...pane, preview: false, groupId: 'group:default', spaceId } });
      else movePaneToSpace(id, spaceId);
    }
    if (await popOutSpace(spaceId, at)) { letGoOfRow(); return; }
    // No window: every tab where it was.
    const back = usePaneStore.getState();
    for (const [id, space] of from) movePaneToSpace(id, isLiveSpaceId(space, back.spaces) ? space : DEFAULT_SPACE_ID);
    // The project may have let go of its own already: the ordinary way back.
    bringHome(spaceId);
  };

  if (!isDetached) {
    listen(TEAR_OFF_EVENT, (e: CustomEvent<TearOffDetail>) => {
      // Answered: `requestTearOff` reads it, so a window with no handler falls back.
      e.preventDefault();
      void tearOff(e.detail.paneIds, e.detail.at);
    });
  }

  // ── The drag ──────────────────────────────────────────────────────────────
  if (isTauriMac && !isDetached) {
    let dragged: HTMLElement | null = null;
    const remember = (e: DragEvent) => { dragged = e.target instanceof HTMLElement ? e.target : null; };
    const away = (e: Event) => {
      const el = dragged;
      if (!el) return;
      if ((e as CustomEvent<{ away: boolean }>).detail.away) el.dataset.dragAway = 'true';
      else delete el.dataset.dragAway;
    };
    const ended = () => { void tauriInvoke('window_drag_ended').catch(() => {}); };
    // A tab coming from ANOTHER window: that window moves it, once the shell
    // says where it was dropped. Letting this page's drop targets act as well
    // would open a second copy of it here.
    const foreign = (e: DragEvent) => {
      if (draggedPaneId() !== null) return;
      const types = e.dataTransfer?.types ?? [];
      if (!types.includes(DND_TYPES.PANEL_ID) && !types.includes(DND_TYPES.PANE_TAB)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    stops.push(onPaneDragStart((raw) => {
      const id = plainId(raw);
      const s = usePaneStore.getState();
      const { tr: t, topicsRef } = latest.current;
      const topic = topicsRef.current[id];
      const inProject = s.panes[id] || topic ? null : findProjectPane(id, knownProjects()) as Pane | null;
      if (isDraftPaneId(id) || !(s.panes[id] || inProject || projectOf(id))) return;
      // Already elsewhere: its own window moves it.
      if (holderOf(id) && s.panes[id]) return;
      const title = topic?.name ?? (s.panes[id] ?? inProject)?.title ?? '';
      void tauriInvoke<DragOutcome>('window_drag_track', {
        startedAt: Date.now(),
        text: { title, releaseNew: t('window.drag.releaseNew'), releaseThere: t('window.drag.releaseThere'), esc: 'Esc', escHint: t('window.drag.escHint') },
      }).then(async (out) => {
        if (out.kind !== 'window' && out.kind !== 'outside') return;
        // WKWebView can lose the `dragend` of a drop outside the page. On the
        // document: the preview listens there (`dragPreview.ts`).
        document.dispatchEvent(new Event('dragend', { bubbles: true }));
        const at = { x: out.x, y: out.y };
        if (out.kind === 'window' && out.label && canLandOn(out.label, id)) {
          beginNativeViewMovesToAnotherWindow();
          if (await showPaneInWindow(out.label, id, true, inProject)) return;
        }
        await tearOff([id], at);
      }).catch(() => { /* an older shell without the command: the drag stays in the window */ });
    }));
    listen('dragstart', remember, true);
    listen('dragend', ended, true);
    listen('dragover', foreign, true);
    listen('drop', foreign, true);
    listen('topics:drag-away', away);
  }

  // ── Asked by another window, through the shell ────────────────────────────
  {
    const onShow = (e: Event) => {
      const { paneId, adopt, pane } = (e as CustomEvent<ShowPaneDetail>).detail;
      const { topicsRef, opensAsProjectPane } = latest.current;
      const s = usePaneStore.getState();
      if (adopt) {
        const own = spaceWindowId();
        const topic = topicsRef.current[paneId];
        if (opensAsProjectPane(topic)) {
          if (!isWindowSpace(own)) {
            releaseStray(paneId);
            openTopic(paneId);
            return;
          }
          if (!s.panes[paneId]) s.dispatch({ type: 'OPEN_PANE', payload: { ...asStray({ id: paneId, type: 'chat', title: topic?.name ?? '' }, topic!.projectPath!), groupId: 'group:default', spaceId: own! } });
        }
        if (pane && !s.panes[paneId]) {
          s.dispatch({ type: 'OPEN_PANE', payload: { ...pane, preview: false, groupId: 'group:default', spaceId: own ?? s.activeSpaceId } });
        } else {
          bringPaneIntoSpace(paneId, own ?? s.activeSpaceId);
        }
        const stray = usePaneStore.getState().panes[paneId];
        if (!isWindowSpace(own) && isStrayProjectPane(stray)) { openHome([stray.projectPath]); return; }
      }
      showHere(paneId);
    };
    const onGo = (e: Event) => {
      const { paneId } = (e as CustomEvent<ShowPaneDetail>).detail;
      const here = () => showHere(paneId);
      if (!goElsewhere(paneId, here)) here();
    };
    listen(SHOW_PANE_EVENT, onShow);
    listen(GO_TO_PANE_EVENT, onGo);
  }

  // ── A file opened from a torn-off window ──────────────────────────────────
  // The project's window answers these two events, and here there is none: the
  // file opens beside the tab that asked for it.
  const own = spaceWindowId();
  if (isWindowSpace(own)) {
    const open = (path: string | undefined, project: string | null, diff: Partial<Pane>) => {
      const s = usePaneStore.getState();
      const front = s.focusedPaneId ? s.panes[s.focusedPaneId] : undefined;
      if (!path || front?.type === 'project') return;
      const projectPath = project ?? (front && projectOf(front.id));
      if (!projectPath || s.panes[createPaneId('project', projectPath)]?.spaceId === own) return;
      const known = Object.values(s.panes).find((p) => p.type === 'file' && p.filePath === path && !!p.diff === !!diff.diff && p.spaceId === own);
      const id = known?.id ?? createPaneId('file');
      if (!known) s.dispatch({ type: 'OPEN_PANE', payload: { ...asStray({ id, type: 'file', title: path.split('/').pop() ?? path, filePath: path, ...diff }, projectPath), groupId: 'group:default', spaceId: own! } });
      showHere(id);
    };
    const onFile = (e: Event) => {
      const d = (e as CustomEvent<{ path?: string; topicId?: string }>).detail;
      open(d?.path, d?.topicId?.startsWith('project:') ? getProjectPathFromPaneId(d.topicId) : null, {});
    };
    const onDiff = (e: Event) => {
      const d = (e as CustomEvent<{ filePath?: string; projectPath?: string }>).detail;
      open(d?.filePath, d?.projectPath ?? null, { diff: true, diffProjectPath: d?.projectPath });
    };
    listen('open-file', onFile);
    listen('open-file-diff', onDiff);
  }

  // ── A window closed, or the app restarted ─────────────────────────────────
  const inMain = isTauri && !isDetached && currentWindowLabel() === FALLBACK_LABEL;
  if (inMain) {
    const onClosed = (e: Event) => {
      const { spaceId, pages } = (e as CustomEvent<{ spaceId: string; pages?: string[] }>).detail;
      carryNativeViews(pages ?? []);
      // A group the user made stays a group, it is just drawn here again.
      if (isWindowSpace(spaceId)) bringHome(spaceId);
    };
    listen('topics:space-window-closed', onClosed);
  }

  const restore = () => {
    if (!inMain || restored) return;
    restored = true;
    // Only the groups found at the start: one torn off a moment later is waiting
    // for its window, which has not announced itself yet.
    const homeless = new Set(Object.keys(usePaneStore.getState().spaces).filter(isWindowSpace));
    void (async () => {
      const saved = await tauriInvoke<Record<string, SavedFrame>>('window_spaces_saved').catch(() => ({}));
      for (const [space, f] of Object.entries(saved)) {
        if (isLiveSpaceId(space, usePaneStore.getState().spaces) && membersOf(space).length > 0) {
          if (await popOutSpace(space, { x: f.x, y: f.y, width: f.w, height: f.h, focus: false })) homeless.delete(space);
        } else {
          void tauriInvoke('window_space_forget', { space }).catch(() => {});
        }
      }
      setTimeout(() => {
        const open = spaceWindowsNow();
        for (const id of homeless) if (!open.has(id)) bringHome(id);
      }, HOMELESS_GRACE_MS);
    })();
  };

  // A torn-off window with no tab left has nothing to show: it closes, and the
  // close tells the main window, which drops the empty group.
  if (isWindowSpace(own)) {
    let hadTabs = latest.current.hadTabs.current;
    const count = () => {
      if (membersOf(own!).length > 0) { hadTabs = true; return; }
      if (!hadTabs) return;
      hadTabs = false;
      // Once the writes in progress are over: a list replaced passes through empty.
      setTimeout(() => {
        if (membersOf(own!).length > 0) hadTabs = true;
        else void tauriInvoke('window_close_self').catch(() => {});
      });
    };
    count();
    stops.push(usePaneStore.subscribe(count));
  }

  return { goElsewhere, restore, stop: () => stops.forEach((stop) => stop()) };
}
