/**
 * Tabs across windows: drag out, drop on another window, click on one that is
 * elsewhere, close and restart (WINDOW-01..05). The rules are in
 * `lib/windowTabs.ts`, the pointer is read by the shell (`window_tear_off.rs`).
 */
import { useCallback, useEffect, useRef } from 'react';
import type { Topic } from '../types';
import { usePaneStore } from '../state/pane/store';
import { isLiveSpaceId, resolvePaneSpace } from '../state/pane/reducers/spaces';
import { DEFAULT_SPACE_ID, type Pane, type PaneType } from '../state/pane/types';
import { flushPaneStoreNow } from '../state/pane/middleware';
import { spaceWindowsNow } from '../state/windowPresence';
import { expectWindow, giveUpWindow, learnShell, windowsSettled } from '../state/tornOffWindows';
import { createPaneId, getProjectPathFromPaneId, isDraftPaneId } from '../state/pane/adapters/paneConfig';
import { askInFront, asStray, findProjectPane, isProjectTabOut, isStrayProjectPane, paneIdInProject } from '../lib/projectPanes';
import { bringPaneIntoSpace, movePaneToSpace, releaseStray } from '../components/Layout/spaceHelpers';
import { clearPanelGridStorage } from '../components/Layout/usePanelGridPersistence';
import { DND_TYPES } from '../lib/dndTypes';
import { draggedPaneId, onPaneDragStart } from '../lib/dragPayload';
import { endDragPreview } from '../lib/dragPreview';
import { claimSpaceLocally, popOutSpace } from '../lib/popOutSpace';
import { beginNativeViewMovesToAnotherWindow, carryNativeViews } from '../lib/shell/nativeBrowserViews';
import { isTauri, isTauriMac } from '../lib/shell/index';
import { currentWindowLabel, tauriInvoke } from '../lib/shell/tauri';
import { spaceWindowId } from '../lib/windowRole';
import {
  GO_TO_PANE_EVENT, SHOW_PANE_EVENT, canMoveTabs, createWindowSpaceId, isWindowSpace, letGoOfRow, onTearOffRequest, savedWindows, showPaneInWindow, splitSaved, windowHolding,
  type GoToPaneDetail, type ProjectRequest, type SavedFrame, type ShowPaneDetail,
} from '../lib/windowTabs';
import { landFlight } from '../lib/tabFlight';
import { focusProjectPane } from '../lib/projectTabRequests';
import { useRefMirror } from './useRefMirror';
import { useT } from './useT';
import { projectRootOf } from '../state/projectRoots';

interface DragOutcome { kind: 'inside' | 'window' | 'outside' | 'cancelled' | 'unsupported'; label?: string; x: number; y: number }

export interface WindowTabsArgs {
  isDetached: boolean;
  ready: boolean;
  topicsRef: { current: Record<string, Topic> };
  opensAsProjectPane: (topic: Topic | undefined | null) => boolean;
  /** Show a tab in THIS window, whatever its kind. */
  showHere: (paneId: string) => void;
  /** Open a chat the ordinary way: a project's chat goes back into its project. */
  openTopic: (topicId: string) => void;
  openProject: (projectPath: string) => void;
  /** Open a tab in a project this window draws. */
  addInProject: (projectPath: string, type: PaneType, subType?: string) => void;
  knownProjects: () => Iterable<string>;
}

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

export function useWindowTabs(args: WindowTabsArgs) {
  const { isDetached, ready } = args;
  const tr = useT();
  const latest = useRefMirror({ ...args, tr });

  /** The window that shows this tab, a project's chat included. */
  const holderOf = useCallback((id: string): { label: string; paneId: string } | null => {
    if (!isTauri || isDetached) return null;
    const s = usePaneStore.getState();
    const at = { panes: s.panes, spaces: s.spaces, ownSpace: spaceWindowId(), spaceWindows: spaceWindowsNow() };
    if (s.panes[id]) {
      const label = windowHolding(id, at);
      return label ? { label, paneId: id } : null;
    }
    const topic = latest.current.topicsRef.current[id];
    if (!topic?.projectPath || !latest.current.opensAsProjectPane(topic)) return null;
    const label = windowHolding(createPaneId('project', projectRootOf(topic.projectPath)), at);
    // The chat, not its project: over there it selects it inside the project.
    return label ? { label, paneId: id } : null;
  }, [isDetached, latest]);

  /** The project a tab belongs to, chat or not. */
  const projectOf = useCallback((id: string): string | null => {
    const topic = latest.current.topicsRef.current[id];
    if (topic) return latest.current.opensAsProjectPane(topic) && topic.projectPath ? projectRootOf(topic.projectPath) : null;
    const pane = usePaneStore.getState().panes[id] ?? findProjectPane(id, latest.current.knownProjects());
    return pane && isStrayProjectPane(pane) ? projectRootOf(pane.projectPath) : null;
  }, [latest]);

  /** A tab of a project has a place in the project or in a torn-off window. Any
   *  other window would hand it back to the project at once. */
  const canLandOn = useCallback((label: string, id: string): boolean => {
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
  }, [projectOf]);

  /** Bring a project forward here, so that it takes back the tabs that are its
   *  own (`useProjectLayout`). Not when it lives in another window: that one
   *  does it. */
  const openHome = useCallback((projects: Iterable<string>) => {
    for (const path of new Set(projects)) {
      if (!holderOf(createPaneId('project', path))) latest.current.openProject(path);
    }
  }, [holderOf, latest]);

  /** The torn-off group is over: its tabs go back to the main window. */
  const bringHome = useCallback((spaceId: string) => {
    const s = usePaneStore.getState();
    if (!isLiveSpaceId(spaceId, s.spaces)) return;
    const { topicsRef, opensAsProjectPane, openTopic } = latest.current;
    const members = membersOf(spaceId);
    // A tab of a project stays in the store until its project takes it.
    const toProject = members.filter((id) => !isProjectTabOut(s.panes[id]) && opensAsProjectPane(topicsRef.current[id]));
    const strays = members.map((id) => s.panes[id]).filter(isProjectTabOut).map((p) => projectRootOf(p.projectPath));
    s.dispatch({ type: 'SPACE_DELETE', payload: { id: spaceId } });
    clearPanelGridStorage(spaceId);
    openHome(strays);
    for (const id of toProject) {
      releaseStray(id);
      openTopic(id);
    }
  }, [latest, openHome]);

  /** For a click: `true` when another window took it, with what is asked of the
   *  project it has. If that window is gone, the tab is opened here by `otherwise`. */
  const goElsewhere = useCallback((id: string, otherwise: () => void, asks: ProjectRequest | null = null): boolean => {
    const holder = holderOf(id);
    const { panes, spaces } = usePaneStore.getState();
    const torn = resolvePaneSpace(panes[id], spaces);
    if (!holder) {
      // No window of this app has it: the click is what shows it here.
      if (torn === spaceWindowId()) return false;
      if (isWindowSpace(torn)) giveUpWindow(torn);
      else if (spaceWindowsNow().has(torn)) claimSpaceLocally(torn);
      return false;
    }
    void showPaneInWindow(holder.label, holder.paneId, false, asks).then((shown) => {
      if (shown) return;
      const s = usePaneStore.getState();
      const space = resolvePaneSpace(s.panes[id], s.spaces);
      if (isWindowSpace(space)) giveUpWindow(space);
      else claimSpaceLocally(space);
      otherwise();
    });
    return true;
  }, [holderOf]);

  const tearOff = useCallback(async (paneIds: string[], at?: { x: number; y: number }) => {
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
        ? asStray({ id, type: 'chat', title: topic?.name ?? '' }, projectRootOf(topic!.projectPath!))
        : findProjectPane(id, latest.current.knownProjects()) as Pane | null;
      if (pane) incoming.set(id, pane);
      return !!pane;
    });
    if (ids.length === 0) return;
    const own = spaceWindowId();
    // The only tab of its window is already in a window of its own.
    if (isWindowSpace(own) && membersOf(own!).every((id) => ids.includes(id))) return;
    const from = new Map(ids.filter((id) => !incoming.has(id)).map((id) => [id, resolvePaneSpace(store.panes[id], store.spaces)]));
    const spaceId = createWindowSpaceId();
    expectWindow(spaceId);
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
  }, [latest, bringHome]);

  useEffect(() => (isDetached ? undefined : onTearOffRequest((d) => { void tearOff(d.paneIds, d.at); })), [isDetached, tearOff]);

  useEffect(() => { void learnShell(); }, []);

  // ── The drag ──────────────────────────────────────────────────────────────
  const dragged = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!isTauriMac || isDetached) return;
    const remember = (e: DragEvent) => { dragged.current = e.target instanceof HTMLElement ? e.target : null; };
    const away = (e: Event) => {
      const el = dragged.current;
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
    const stop = onPaneDragStart((raw) => {
      if (!canMoveTabs()) return;
      const id = plainId(raw);
      const s = usePaneStore.getState();
      const { tr: t, topicsRef } = latest.current;
      const topic = topicsRef.current[id];
      const inProject = s.panes[id] || topic ? null : findProjectPane(id, latest.current.knownProjects()) as Pane | null;
      if (isDraftPaneId(id) || !(s.panes[id] || inProject || projectOf(id))) return;
      // Already elsewhere: its own window moves it.
      if (holderOf(id) && s.panes[id]) return;
      const title = topic?.name ?? (s.panes[id] ?? inProject)?.title ?? '';
      void tauriInvoke<DragOutcome>('window_drag_track', {
        startedAt: Date.now(),
        text: { title, releaseNew: t('window.drag.releaseNew'), releaseThere: t('window.drag.releaseThere'), esc: 'Esc', escHint: t('window.drag.escHint') },
      }).then(async (out) => {
        if (out.kind !== 'window' && out.kind !== 'outside') return;
        // WKWebView can lose the `dragend` of a drop outside the page.
        endDragPreview();
        window.dispatchEvent(new Event('dragend'));
        const at = { x: out.x, y: out.y };
        if (out.kind === 'window' && out.label && canLandOn(out.label, id)) {
          beginNativeViewMovesToAnotherWindow();
          if (await showPaneInWindow(out.label, id, true, inProject)) return;
        }
        await tearOff([id], at);
      }).catch(() => { /* an older shell without the command: the drag stays in the window */ });
    });
    window.addEventListener('dragstart', remember, true);
    window.addEventListener('dragend', ended, true);
    window.addEventListener('dragover', foreign, true);
    window.addEventListener('drop', foreign, true);
    window.addEventListener('topics:drag-away', away);
    return () => {
      stop();
      window.removeEventListener('dragstart', remember, true);
      window.removeEventListener('dragend', ended, true);
      window.removeEventListener('dragover', foreign, true);
      window.removeEventListener('drop', foreign, true);
      window.removeEventListener('topics:drag-away', away);
    };
  }, [isDetached, holderOf, latest, tearOff, projectOf, canLandOn]);

  /** The project comes forward, opened if it was closed, with that tab in front. */
  const showInProject = useCallback((projectPath: string, paneId: string) => {
    latest.current.openProject(projectPath);
    focusProjectPane(projectPath, paneId);
  }, [latest]);

  // ── Asked by another window, through the shell ────────────────────────────
  // Tabs handed to this window before it has read the chats: taken for loose
  // ones, a project's chat would lose its project and be drawn twice.
  const early = useRef<ShowPaneDetail[]>([]);
  useEffect(() => {
    if (!ready) return;
    for (const detail of early.current.splice(0)) window.dispatchEvent(new CustomEvent(SHOW_PANE_EVENT, { detail }));
  }, [ready]);
  useEffect(() => {
    if (!isTauri) return;
    const onShow = (e: Event) => {
      const { paneId, adopt, pane, flight } = (e as CustomEvent<ShowPaneDetail>).detail;
      const { topicsRef, opensAsProjectPane, openTopic, showHere, ready: read } = latest.current;
      const s = usePaneStore.getState();
      const asks = pane && 'inProject' in pane ? pane : null;
      if ((adopt || asks) && !read) { early.current.push({ paneId, adopt, pane }); return; }
      if (asks?.showPane) { showInProject(asks.inProject, asks.showPane); return; }
      if (asks) { latest.current.addInProject(asks.inProject, asks.type, asks.subType); return; }
      if (adopt) {
        // Answered once the tab is drawn.
        if (flight) void landFlight(flight, paneId);
        const own = spaceWindowId();
        const topic = topicsRef.current[paneId];
        if (opensAsProjectPane(topic)) {
          if (!isWindowSpace(own)) {
            if (!isProjectTabOut(s.panes[paneId])) { openTopic(paneId); return; }
          } else if (!s.panes[paneId]) s.dispatch({ type: 'OPEN_PANE', payload: { ...asStray({ id: paneId, type: 'chat', title: topic?.name ?? '' }, projectRootOf(topic!.projectPath!)), groupId: 'group:default', spaceId: own! } });
        }
        if (pane && !asks && !s.panes[paneId]) {
          s.dispatch({ type: 'OPEN_PANE', payload: { ...(pane as Pane), preview: false, groupId: 'group:default', spaceId: own ?? s.activeSpaceId } });
        } else {
          bringPaneIntoSpace(paneId, own ?? s.activeSpaceId);
        }
        // At once: the window that asked is saving too, and its copy would
        // undo a move still waiting for the debounce.
        void flushPaneStoreNow();
        const stray = usePaneStore.getState().panes[paneId];
        if (!isWindowSpace(own) && isProjectTabOut(stray)) {
          askInFront(paneIdInProject(stray));
          openHome([projectRootOf(stray.projectPath)]);
          return;
        }
      }
      showHere(paneId);
    };
    window.addEventListener(SHOW_PANE_EVENT, onShow);
    return () => window.removeEventListener(SHOW_PANE_EVENT, onShow);
  }, [latest, openHome, showInProject]);

  // A row clicked here, in the app as in a browser.
  useEffect(() => {
    const onGo = (e: Event) => {
      const { paneId, inProject } = (e as CustomEvent<GoToPaneDetail>).detail;
      if (inProject) {
        const show = () => showInProject(inProject, paneId);
        if (!goElsewhere(createPaneId('project', inProject), show, { inProject, type: 'file', showPane: paneId })) show();
        return;
      }
      const here = () => latest.current.showHere(paneId);
      if (!goElsewhere(paneId, here)) here();
    };
    window.addEventListener(GO_TO_PANE_EVENT, onGo);
    return () => window.removeEventListener(GO_TO_PANE_EVENT, onGo);
  }, [latest, goElsewhere, showInProject]);

  // ── A file opened from a torn-off window ──────────────────────────────────
  // The project's window answers these two events, and here there is none: the
  // file opens beside the tab that asked for it.
  useEffect(() => {
    const own = spaceWindowId();
    if (!isWindowSpace(own)) return;
    const open = (path: string | undefined, project: string | null, diff: Partial<Pane>) => {
      const s = usePaneStore.getState();
      const front = s.focusedPaneId ? s.panes[s.focusedPaneId] : undefined;
      if (!path || front?.type === 'project') return;
      const projectPath = project ?? (front && projectOf(front.id));
      if (!projectPath || s.panes[createPaneId('project', projectPath)]?.spaceId === own) return;
      const known = Object.values(s.panes).find((p) => p.type === 'file' && p.filePath === path && !!p.diff === !!diff.diff && p.spaceId === own);
      const id = known?.id ?? createPaneId('file');
      if (!known) s.dispatch({ type: 'OPEN_PANE', payload: { ...asStray({ id, type: 'file', title: path.split('/').pop() ?? path, filePath: path, ...diff }, projectPath), groupId: 'group:default', spaceId: own! } });
      latest.current.showHere(id);
    };
    const onFile = (e: Event) => {
      const d = (e as CustomEvent<{ path?: string; topicId?: string }>).detail;
      open(d?.path, d?.topicId?.startsWith('project:') ? getProjectPathFromPaneId(d.topicId) : null, {});
    };
    const onDiff = (e: Event) => {
      const d = (e as CustomEvent<{ filePath?: string; projectPath?: string }>).detail;
      open(d?.filePath, d?.projectPath ?? null, { diff: true, diffProjectPath: d?.projectPath });
    };
    window.addEventListener('open-file', onFile);
    window.addEventListener('open-file-diff', onDiff);
    return () => {
      window.removeEventListener('open-file', onFile);
      window.removeEventListener('open-file-diff', onDiff);
    };
  }, [latest, projectOf]);

  // ── A window closed, or the app restarted ─────────────────────────────────
  const inMain = isTauri && !isDetached && currentWindowLabel() === FALLBACK_LABEL;
  useEffect(() => {
    if (!inMain) return;
    const onClosed = (e: Event) => {
      const { spaceId, pages } = (e as CustomEvent<{ spaceId: string; pages?: string[] }>).detail;
      carryNativeViews(pages ?? []);
      // A group the user made stays a group, it is just drawn here again.
      if (isWindowSpace(spaceId)) bringHome(spaceId);
    };
    window.addEventListener('topics:space-window-closed', onClosed);
    return () => window.removeEventListener('topics:space-window-closed', onClosed);
  }, [inMain, bringHome]);

  const restored = useRef(false);
  useEffect(() => {
    if (!inMain || !ready || restored.current) return;
    restored.current = true;
    // Only the groups found at the start: one torn off a moment later is waiting
    // for its window, which has not announced itself yet.
    const homeless = new Set(Object.keys(usePaneStore.getState().spaces).filter(isWindowSpace));
    void (async () => {
      const saved = await savedWindows();
      if (!saved) return;
      const forget = (space: string) => { void tauriInvoke('window_space_forget', { space }).catch(() => {}); };
      const live = ([space]: [string, SavedFrame]) => isLiveSpaceId(space, usePaneStore.getState().spaces) && membersOf(space).length > 0;
      const all = Object.entries(saved);
      for (const gone of all.filter((s) => !live(s))) forget(gone[0]);
      const { reopen, closed } = splitSaved(all.filter(live));
      for (const space of closed) {
        homeless.delete(space);
        // A group the user made stays a group, drawn here again.
        if (isWindowSpace(space)) bringHome(space);
        forget(space);
      }
      for (const [space, f] of reopen) {
        expectWindow(space);
        if (await popOutSpace(space, { x: f.x, y: f.y, width: f.w, height: f.h, focus: false })) homeless.delete(space);
      }
      setTimeout(() => {
        const open = spaceWindowsNow();
        for (const id of homeless) if (!open.has(id)) bringHome(id);
        windowsSettled();
      }, HOMELESS_GRACE_MS);
    })();
  }, [inMain, ready, bringHome]);

  // A torn-off window with no tab left has nothing to show: it closes, and the
  // close tells the main window, which drops the empty group.
  const own = spaceWindowId();
  const count = usePaneStore((s) => (isWindowSpace(own)
    ? (s.groups['group:default']?.paneIds ?? []).filter((id) => resolvePaneSpace(s.panes[id], s.spaces) === own).length
    : -1));
  const hadTabs = useRef(false);
  useEffect(() => {
    if (!isTauri || count < 0) return;
    if (count > 0) { hadTabs.current = true; return; }
    if (hadTabs.current) void tauriInvoke('window_close_self').catch(() => {});
  }, [count]);

  return { goElsewhere };
}
