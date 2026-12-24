/**
 * A project's own tabs, seen from outside its window (WINDOW-06).
 *
 * The terminals, files, browsers and views of a project live in the project's
 * layout, not in the pane store: whoever moves a tab between windows asks here
 * which project holds it. The mounted projects answer for themselves; the
 * others are read from the layout they saved.
 */
import type { Pane } from '../types';
import { projectPanesLocalKey } from '../state/pane/adapters';
import { usePaneStore } from '../state/pane/store';
import { isLiveSpaceId } from '../state/pane/reducers/spaces';
import { STRAY_KEY, isBranded } from './strayPanes';
import { isWindowSpace } from './windowTabs';

const mounted = new Map<string, () => readonly Pane[]>();

export function registerProjectPanes(projectPath: string, read: () => readonly Pane[]): () => void {
  mounted.set(projectPath, read);
  return () => { if (mounted.get(projectPath) === read) mounted.delete(projectPath); };
}

function savedPanes(projectPath: string): readonly Pane[] {
  try {
    const saved = JSON.parse(localStorage.getItem(projectPanesLocalKey(projectPath)) ?? '{}') as { nonChatPanes?: Pane[] };
    return Array.isArray(saved.nonChatPanes) ? saved.nonChatPanes : [];
  } catch {
    return [];
  }
}

/** The tab, stamped with its project: that is how it finds its way back. */
export function findProjectPane(paneId: string, knownProjects: Iterable<string>): Pane | null {
  const stamp = (pane: Pane | undefined, projectPath: string) =>
    (pane && pane.type !== 'chat' && pane.type !== 'project' ? asStray(pane, projectPath) : null);
  for (const [projectPath, read] of mounted) {
    const found = stamp(read().find((p) => p.id === paneId), projectPath);
    if (found) return found;
  }
  for (const projectPath of knownProjects) {
    if (mounted.has(projectPath)) continue;
    const found = stamp(savedPanes(projectPath).find((p) => p?.id === paneId), projectPath);
    if (found) return found;
  }
  return null;
}

/**
 * A tab of a project as a tab of a window: branded, and WITHOUT the terminal
 * session or the topic it holds (the id already says which).
 *
 * That omission is what keeps the process alive. When the tab goes back to its
 * project it leaves the store with a tombstone, the only removal every client
 * respects; and the server retires what a tombstoned pane held, i.e. it ends
 * the session and archives the chat (`pane-retirement-cascade.ts`). A pane that
 * names nothing retires nothing.
 */
export function asStray(pane: Pane, projectPath: string): Pane {
  const { topicId: _topic, terminalSessionId: _session, spaceId: _space, ...rest } = pane;
  return { ...rest, projectPath, preview: false, stableKey: STRAY_KEY + pane.id };
}

/** May this pane leave the store for good without ending what it shows? */
export function canLeaveStore(pane: { stableKey?: string; projectPath?: string; topicId?: string; terminalSessionId?: string } | undefined): boolean {
  return isBranded(pane) && !pane!.topicId && !pane!.terminalSessionId;
}

/** This tab is back in its project: it stops being a tab of any window, on
 *  every client. Refused for a tab that would take its process along. */
export function releaseStray(paneId: string): void {
  const s = usePaneStore.getState();
  if (canLeaveStore(s.panes[paneId])) s.dispatch({ type: 'RECLAIM_PANE', payload: { id: paneId } });
}

/** Is this pane a tab of a live torn-off window? */
export function isTornOff(paneId: string): boolean {
  const s = usePaneStore.getState();
  const space = s.panes[paneId]?.spaceId;
  return isWindowSpace(space) && isLiveSpaceId(space!, s.spaces);
}
