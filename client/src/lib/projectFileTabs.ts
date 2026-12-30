/**
 * The saved tabs of a project, read for the column, and among them the files.
 *
 * A project's own tabs live in the project's layout, not in the pane store: a
 * mounted window answers for itself (`mountedProjectPanes`), a project that is
 * not on screen is read from the record its window saved.
 */
import type { Pane } from '../types';
import { getPaneConfig, projectPanesLocalKey } from '../state/pane/adapters';
import { mountedProjectPanes } from './projectPanes';

/** A file, or the log of a process, open in a tab of a project. */
export interface ProjectFileTab {
  /** What the tab is called, word for word. */
  name: string;
  /** The file's path; none for a process log. */
  path?: string;
  kind: 'file' | 'process-log';
  /** The folder whose window holds the tab: a worktree's is not its project's. */
  folder: string;
  /** Its tabs, the file before its diff: a file is one row however many show it. */
  paneIds: string[];
}

interface ProjectPaneEntries {
  ids: string[];
  browserTitles: Map<string, string>;
  browserUrls: Map<string, string>;
  panes: readonly Pane[];
}

/**
 * Read persisted pane IDs for a project's INNER ProjectWindow from
 * localStorage (`topics-project-panes-<hash>`), the key
 * `useProjectPersistenceSave` writes on every layout change. Not
 * `usePaneStore.getState().projects[path]`: that one captured the App-level
 * panes, not the project's (see `Layout/hooks/projectPersistence.ts`).
 *
 * `buildSidebarItems` runs inside TopicTree's useMemo, so synchronous
 * localStorage reads are fine. The contents are not a dependency of that memo:
 * the caller passes the live `projectOpenPanes`, and rebuilds when a record is
 * rewritten (`subscribeProjectPanes`).
 */
export function readProjectPaneEntries(projectPath: string): ProjectPaneEntries {
  const browserTitles = new Map<string, string>();
  const browserUrls = new Map<string, string>();
  const none: ProjectPaneEntries = { ids: [], browserTitles, browserUrls, panes: [] };
  try {
    const raw = localStorage.getItem(projectPanesLocalKey(projectPath));
    if (!raw) return none;
    const parsed = JSON.parse(raw) as { nonChatPanes?: Pane[]; openChatTopicIds?: string[] };
    const panes = Array.isArray(parsed.nonChatPanes) ? parsed.nonChatPanes.filter((p) => typeof p?.id === 'string') : [];
    const ids: string[] = [];
    for (const p of panes) {
      ids.push(p.id);
      // A project-internal browser persists its whole Pane (incl. the page
      // title) in this record, and the global pane store never sees it. Lift
      // the title so the sidebar row matches the tab label, same as the store
      // path does for top-level browsers.
      if (!p.id.startsWith('browser:')) continue;
      if (typeof p.title === 'string' && p.title.trim()) browserTitles.set(p.id, p.title.trim());
      if (typeof p.url === 'string' && p.url) browserUrls.set(p.id, p.url);
    }
    if (Array.isArray(parsed.openChatTopicIds)) {
      for (const tid of parsed.openChatTopicIds) {
        if (typeof tid === 'string') ids.push(`chat:${tid}`);
      }
    }
    return { ids, browserTitles, browserUrls, panes };
  } catch {
    return none;
  }
}

/**
 * The files and process logs open in the tabs of `folder`, in the order of the
 * tabs. One per path, the rule of the count on the project's tab
 * (`state/projectOpenFiles.ts`). `elsewhere`: the ids open as a tab of a window,
 * which have a row of their own (WINDOW-06).
 */
export function projectFileTabs(folder: string, saved: readonly Pane[], elsewhere: ReadonlySet<string>): ProjectFileTab[] {
  const tabs = new Map<string, ProjectFileTab>();
  const onlyDiff = new Set<string>();
  for (const pane of mountedProjectPanes(folder) ?? saved) {
    if (pane.type !== 'file' && pane.type !== 'process-log') continue;
    if (elsewhere.has(pane.id) || (pane.type === 'file' && !pane.filePath)) continue;
    const name = pane.title || getPaneConfig(pane.type).label;
    const key = pane.type === 'file' ? `file:${pane.filePath}` : pane.id;
    const known = tabs.get(key);
    if (!known) {
      if (pane.diff) onlyDiff.add(key);
      tabs.set(key, { name, kind: pane.type, folder, paneIds: [pane.id], ...(pane.type === 'file' ? { path: pane.filePath } : {}) });
    } else if (pane.diff || !onlyDiff.delete(key)) {
      known.paneIds.push(pane.id);
    } else {
      known.paneIds.unshift(pane.id);
      known.name = name;
    }
  }
  return [...tabs.values()];
}
