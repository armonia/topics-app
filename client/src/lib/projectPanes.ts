/**
 * A project's own tabs, seen from outside its window (WINDOW-06).
 *
 * The terminals, files, browsers and views of a project live in the project's
 * layout, not in the pane store: whoever moves a tab between windows asks here
 * which project holds it. The mounted projects answer for themselves; the
 * others are read from the layout they saved.
 */
import type { Pane } from '../types';
import { createPaneId, projectPanesLocalKey } from '../state/pane/adapters';

const mounted = new Map<string, () => readonly Pane[]>();

export function registerProjectPanes(projectPath: string, read: () => readonly Pane[]): () => void {
  mounted.set(projectPath, read);
  return () => { if (mounted.get(projectPath) === read) mounted.delete(projectPath); };
}

/** The tabs a mounted project holds now, or nothing when it is not mounted here. */
export const mountedProjectPanes = (projectPath: string): readonly Pane[] | undefined => mounted.get(projectPath)?.();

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

const STRAY_KEY = 'project-tab:';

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

const isBranded = (pane: { stableKey?: string; projectPath?: string } | null | undefined) =>
  !!pane?.projectPath && !!pane.stableKey?.startsWith(STRAY_KEY);

/** A tab of a project, a chat included, that a window holds until its project
 *  takes it back. */
export function isProjectTabOut<T extends { type: string; projectPath?: string; stableKey?: string }>(pane: T | null | undefined): pane is T & { projectPath: string } {
  return isBranded(pane) && pane!.type !== 'project';
}

/** The id the tab has inside its project: a chat's is not its id in the store. */
export function paneIdInProject(pane: { id: string; type: string }): string {
  return pane.type === 'chat' ? createPaneId('chat', pane.id) : pane.id;
}

/** Tabs a person asked back ("Riporta", a drop): their project puts them in
 *  front when it has them. A closed window or a restart asks for none. */
const askedInFront = new Set<string>();
export const askInFront = (innerPaneId: string): void => { askedInFront.add(innerPaneId); };
export const takeAskedInFront = (innerPaneId: string): boolean => askedInFront.delete(innerPaneId);

/** A tab of a project, other than a chat, that is for now a tab of a window:
 *  nothing else names the project of one of these, a chat has its topic. */
export function isStrayProjectPane<T extends { type: string; projectPath?: string; stableKey?: string }>(pane: T | null | undefined): pane is T & { projectPath: string } {
  return isBranded(pane) && pane!.type !== 'chat' && pane!.type !== 'project';
}

/** May this pane leave the store for good without ending what it shows? */
export function canLeaveStore(pane: { stableKey?: string; projectPath?: string; topicId?: string; terminalSessionId?: string } | undefined): boolean {
  return isBranded(pane) && !pane!.topicId && !pane!.terminalSessionId;
}
