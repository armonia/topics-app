/**
 * Tabs across windows: drag out, drop on another window, click on one that is
 * elsewhere, close and restart (WINDOW-01..05). The rules are in
 * `lib/windowTabs.ts`, the pointer is read by the shell (`window_tear_off.rs`).
 */
import { useCallback, useEffect, useRef } from 'react';
import type { Topic } from '../types';
import { usePaneStore } from '../state/pane/store';
import { isLiveSpaceId, resolvePaneSpace } from '../state/pane/reducers/spaces';
import { DEFAULT_SPACE_ID, type PaneType } from '../state/pane/types';
import { spaceWindowsNow } from '../state/windowPresence';
import { createPaneId } from '../state/pane/adapters/paneConfig';
import { bringPaneIntoSpace, movePaneToSpace } from '../components/Layout/spaceHelpers';
import { clearPanelGridStorage } from '../components/Layout/usePanelGridPersistence';
import { DND_TYPES } from '../lib/dndTypes';
import { draggedPaneId, onPaneDragStart } from '../lib/dragPayload';
import { endDragPreview } from '../lib/dragPreview';
import { popOutSpace } from '../lib/popOutSpace';
import { beginNativeViewMovesToAnotherWindow } from '../lib/shell/nativeBrowserViews';
import { isTauri, isTauriMac } from '../lib/shell/index';
import { currentWindowLabel, tauriInvoke } from '../lib/shell/tauri';
import { spaceWindowId } from '../lib/windowRole';
import {
  SHOW_PANE_EVENT, createWindowSpaceId, isWindowSpace, letGoOfRow, onTearOffRequest, showPaneInWindow, windowHolding,
  type ShowPaneDetail,
} from '../lib/windowTabs';
import { useRefMirror } from './useRefMirror';
import { useT } from './useT';

interface DragOutcome { kind: 'inside' | 'window' | 'outside' | 'cancelled' | 'unsupported'; label?: string; x: number; y: number }
interface SavedFrame { x: number; y: number; w: number; h: number }

export interface WindowTabsArgs {
  isDetached: boolean;
  ready: boolean;
  topicsRef: { current: Record<string, Topic> };
  opensAsProjectPane: (topic: Topic | undefined | null) => boolean;
  /** Show a tab in THIS window, whatever its kind. */
  showHere: (paneId: string) => void;
  /** Open a chat the ordinary way: a project's chat goes back into its project. */
  openTopic: (topicId: string) => void;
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
    const label = windowHolding(createPaneId('project', topic.projectPath), at);
    // The chat, not its project: over there it selects it inside the project.
    return label ? { label, paneId: id } : null;
  }, [isDetached, latest]);

  /** The torn-off group is over: its tabs go back to the main window. */
  const bringHome = useCallback((spaceId: string) => {
    const s = usePaneStore.getState();
    if (!isLiveSpaceId(spaceId, s.spaces)) return;
    const { topicsRef, opensAsProjectPane, openTopic } = latest.current;
    const toProject = membersOf(spaceId).filter((id) => opensAsProjectPane(topicsRef.current[id]));
    s.dispatch({ type: 'SPACE_DELETE', payload: { id: spaceId } });
    clearPanelGridStorage(spaceId);
    for (const id of toProject) {
      s.dispatch({ type: 'PURGE_ORPHAN_PANE', payload: { id } });
      openTopic(id);
    }
  }, [latest]);

  /** For a click: `true` when another window took it. If that window is gone,
   *  the tab is opened here by `otherwise`. */
  const goElsewhere = useCallback((id: string, otherwise: () => void): boolean => {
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
  }, [holderOf, bringHome]);

  const tearOff = useCallback(async (paneIds: string[], at?: { x: number; y: number }) => {
    const { topicsRef, opensAsProjectPane } = latest.current;
    const store = usePaneStore.getState();
    // A chat inside a project has no pane of its own yet. The other tabs of a
    // project belong to its layout and stay there.
    const ids = paneIds.map(plainId).filter((id) => store.panes[id] || opensAsProjectPane(topicsRef.current[id]));
    if (ids.length === 0) return;
    const own = spaceWindowId();
    // The only tab of its window is already in a window of its own.
    if (isWindowSpace(own) && membersOf(own!).every((id) => ids.includes(id))) return;
    const from = new Map(ids.map((id) => [id, store.panes[id] ? resolvePaneSpace(store.panes[id], store.spaces) : null]));
    const spaceId = createWindowSpaceId();
    const first = ids[0]!;
    store.dispatch({ type: 'SPACE_UPSERT', payload: { space: { id: spaceId, name: topicsRef.current[first]?.name ?? store.panes[first]?.title ?? '' } } });
    for (const id of ids) {
      if (store.panes[id]) movePaneToSpace(id, spaceId);
      else store.dispatch({ type: 'OPEN_PANE', payload: { id, type: 'chat' as PaneType, topicId: id, title: topicsRef.current[id]?.name, preview: false, groupId: 'group:default', spaceId } });
    }
    if (await popOutSpace(spaceId, at)) { letGoOfRow(); return; }
    // No window: every tab where it was.
    const back = usePaneStore.getState();
    for (const [id, space] of from) {
      if (space === null) back.dispatch({ type: 'PURGE_ORPHAN_PANE', payload: { id } });
      else movePaneToSpace(id, isLiveSpaceId(space, back.spaces) ? space : DEFAULT_SPACE_ID);
    }
    back.dispatch({ type: 'SPACE_DELETE', payload: { id: spaceId } });
  }, [latest]);

  useEffect(() => (isDetached ? undefined : onTearOffRequest((d) => { void tearOff(d.paneIds, d.at); })), [isDetached, tearOff]);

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
      const id = plainId(raw);
      const s = usePaneStore.getState();
      const { tr: t, topicsRef, opensAsProjectPane } = latest.current;
      const topic = topicsRef.current[id];
      if (!s.panes[id] && !opensAsProjectPane(topic)) return;
      // Already elsewhere: its own window moves it.
      if (holderOf(id) && s.panes[id]) return;
      const title = topic?.name ?? s.panes[id]?.title ?? '';
      void tauriInvoke<DragOutcome>('window_drag_track', {
        startedAt: Date.now(),
        text: { title, releaseNew: t('window.drag.releaseNew'), releaseThere: t('window.drag.releaseThere'), esc: 'Esc', escHint: t('window.drag.escHint') },
      }).then(async (out) => {
        if (out.kind !== 'window' && out.kind !== 'outside') return;
        // WKWebView can lose the `dragend` of a drop outside the page.
        endDragPreview();
        window.dispatchEvent(new Event('dragend'));
        const at = { x: out.x, y: out.y };
        if (out.kind === 'window' && out.label) {
          const target = [...spaceWindowsNow()].find(([, label]) => label === out.label)?.[0];
          // A chat of a project lives in its project or in a torn-off window:
          // in a group of the user it would be sent back to the project.
          if (!opensAsProjectPane(topic) || out.label === FALLBACK_LABEL || isWindowSpace(target)) {
            beginNativeViewMovesToAnotherWindow();
            await showPaneInWindow(out.label, id, true);
            return;
          }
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
  }, [isDetached, holderOf, latest, tearOff]);

  // ── Asked by another window, through the shell ────────────────────────────
  useEffect(() => {
    if (!isTauri) return;
    const onShow = (e: Event) => {
      const { paneId, adopt } = (e as CustomEvent<ShowPaneDetail>).detail;
      const { topicsRef, opensAsProjectPane, openTopic, showHere } = latest.current;
      const s = usePaneStore.getState();
      if (adopt) {
        const own = spaceWindowId();
        const topic = topicsRef.current[paneId];
        if (opensAsProjectPane(topic)) {
          if (!isWindowSpace(own)) {
            s.dispatch({ type: 'PURGE_ORPHAN_PANE', payload: { id: paneId } });
            openTopic(paneId);
            return;
          }
          if (!s.panes[paneId]) s.dispatch({ type: 'OPEN_PANE', payload: { id: paneId, type: 'chat' as PaneType, topicId: paneId, title: topic?.name, preview: false, groupId: 'group:default', spaceId: own! } });
        }
        bringPaneIntoSpace(paneId, own ?? s.activeSpaceId);
      }
      showHere(paneId);
    };
    window.addEventListener(SHOW_PANE_EVENT, onShow);
    return () => window.removeEventListener(SHOW_PANE_EVENT, onShow);
  }, [latest]);

  // ── A window closed, or the app restarted ─────────────────────────────────
  const inMain = isTauri && !isDetached && currentWindowLabel() === FALLBACK_LABEL;
  useEffect(() => {
    if (!inMain) return;
    const onClosed = (e: Event) => {
      const { spaceId } = (e as CustomEvent<{ spaceId: string }>).detail;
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
