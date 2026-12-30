/**
 * Showing and closing a tab that lives inside a project, from outside its
 * window (a row of the column). The window that holds the tab answers; when none
 * does, the project is not mounted: showing waits for its mount, closing is
 * written in the record it opens from.
 */
import type { Pane } from '../types';
import { enqueuePendingAction, tickPendingAction } from '../contexts/PendingActionContext';
import { addViewTombstone, enqueueProjectPaneFocus, projectPanesLocalKey, saveProjectLayout, viewTombstoneSubject } from '../state/pane/adapters';
import { CLOSE_PROJECT_INNER_PANE_EVENT, type CloseProjectInnerPaneDetail } from './closedRows';

/** Put `paneId` in front inside its project. `true` when a mounted window did;
 *  otherwise the request is parked and applied when the window mounts. */
export function focusProjectPane(projectPath: string, paneId: string): boolean {
  const request = new CustomEvent('topics:focus-project-pane', { detail: { projectPath, paneId }, cancelable: true });
  window.dispatchEvent(request);
  if (!request.defaultPrevented) enqueueProjectPaneFocus(projectPath, paneId);
  return request.defaultPrevented;
}

/** Take a tab out of the saved record of a project that is not mounted here. */
export function closeSavedProjectPane(projectPath: string, paneId: string): void {
  const key = projectPanesLocalKey(projectPath);
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null') as { nonChatPanes?: Pane[] } | null;
    const pane = saved?.nonChatPanes?.find((p) => p?.id === paneId);
    if (!saved || !pane) return;
    // The server may still list it when the project opens: the hydrate adds what
    // is missing, and only a tombstone says that this one was closed.
    addViewTombstone(projectPath, viewTombstoneSubject(pane));
    saveProjectLayout(key, projectPath, { ...saved, nonChatPanes: saved.nonChatPanes!.filter((p) => p?.id !== paneId) });
  } catch { /* an unreadable record has no tab to close */ }
}

/**
 * Close a file or a process log of a project, the way the circle of its tab
 * does: the same countdown, under the same key, so the row and the tab show one.
 * Text typed and not saved is not touched, exactly as with that circle: it is
 * kept, and is there when the file is opened again (WINDOW-08).
 */
export function closeProjectPane(projectPath: string, paneId: string, label: string): void {
  const askWindow = () => !window.dispatchEvent(new CustomEvent<CloseProjectInnerPaneDetail>(CLOSE_PROJECT_INNER_PANE_EVENT, {
    detail: { projectPath, paneIds: [paneId] }, cancelable: true,
  }));
  const key = `close-tab:${paneId}`;
  if (askWindow()) return;
  enqueuePendingAction({
    key, kind: 'close-tab', label,
    commit: () => {
      closeSavedProjectPane(projectPath, paneId);
      // Opened during the countdown: its window holds the tab now, and would save it back.
      askWindow();
    },
  });
  tickPendingAction(key);
}
