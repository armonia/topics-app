/**
 * Everything the new-tab field knows, indexed (NEWTAB-ARC-02). What is on this
 * device (chats, projects, open tabs, history) is there on the first frame; the
 * project's files and scripts come from the server, are kept per project, and
 * join when they land. No row waits for them.
 */
import { useProjectNames } from '../lib/projectLabel';
import { revealOffered } from '../lib/revealInFinder';
import { shellKind } from '../lib/shell';
import { serverHttpBase } from '../lib/shell/net';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { TerminalAgentType } from '../../../shared/terminal-session-types';
import type { LatestFile } from '../../../shared/latest-file';
import { filesApi } from '../lib/api';
import { request } from '../lib/apiBase';
import { familyLabelForPath } from '../lib/boardProjectsStore';
import { useSidebarFolders } from '../lib/sidebarFoldersStore';
import { folderPathLabel, projectItemKey } from '../../../shared/sidebar-folders';
import { useHubEverRead } from '../state/hubLive';
import { buildHistoryRows, findHistoryRows, type HistoryRange, type HistoryRowKind } from '../lib/historyRows';
import { indexNewTab, type NewTabCandidate, type NewTabIndex, type NewTabPlace, type NewTabProject } from '../lib/newtabClassify';
import { newTabProjectPaths } from '../lib/newTabProjects';
import { resolveProjectRoot } from '../lib/projectRoot';
import { useProjectRoots } from '../state/projectRoots';
import { isRealUrl } from '../state/pane/browserPaneUrl';
import { isProjectPaneId, getProjectPathFromPaneId, isTaskWorkspacePath, useClosedTabs } from '../state/pane/adapters';
import { usePaneStore } from '../state/pane/store';
import { pagesSnapshot, subscribeSites } from '../state/browserSiteHistory';
import { SLASH_COMMANDS } from '../components/Chat/slashCommands';
import { useTopics, useWorkspaceProjects } from '../contexts/TopicsContext';
import { useDetectedScripts } from './useDetectedScripts';
import { useFieldActions } from './useFieldActions';
import { useInstalledAgents } from './useInstalledAgents';
import { TERMINAL_AGENT_LABELS } from '../lib/terminalAgents';
import { useT } from './useT';

const FILES_MAX = 20_000;
const NO_FILES: readonly string[] = [];
const COMMANDS = SLASH_COMMANDS.map((c) => c.cmd);

// ── The project's files, kept for the next tab ──────────────────────────────

const fileLists = new Map<string, readonly string[]>();
/** Projects whose list the server cut at its cap. */
const cutLists = new Set<string>();
const fileListeners = new Set<() => void>();
const loading = new Set<string>();

/** False when the server did not answer. */
async function loadFiles(projectPath: string): Promise<boolean> {
  if (loading.has(projectPath)) return true;
  loading.add(projectPath);
  try {
    const { files, truncated } = await filesApi.flatList(projectPath, FILES_MAX);
    if (!Array.isArray(files)) return false;
    if (truncated) cutLists.add(projectPath); else cutLists.delete(projectPath);
    const before = fileLists.get(projectPath);
    // The same list keeps its identity, and with it the index built on it.
    if (before && before.length === files.length && before.every((f, i) => f === files[i])) return true;
    fileLists.set(projectPath, files);
    for (const l of fileListeners) l();
    return true;
  } catch { return false; /* no list: the field works without the files */ } finally {
    loading.delete(projectPath);
  }
}

/** A file just made here is known at once. */
export function noteProjectFile(projectPath: string, path: string): void {
  const files = fileLists.get(projectPath);
  if (files && !files.includes(path)) fileLists.set(projectPath, [...files, path]);
}

const subscribeFiles = (listener: () => void) => {
  fileListeners.add(listener);
  return () => { fileListeners.delete(listener); };
};

export function useProjectFiles(projectPath: string | undefined): readonly string[] {
  const read = () => (projectPath ? fileLists.get(projectPath) ?? NO_FILES : NO_FILES);
  const files = useSyncExternalStore(subscribeFiles, read, read);
  useEffect(() => { if (projectPath) void loadFiles(projectPath); }, [projectPath]);
  return files;
}

/** True when the project's list was cut at the cap: a file it does not show may exist. */
export function useProjectFilesCut(projectPath: string | undefined): boolean {
  const read = () => !!projectPath && cutLists.has(projectPath);
  return useSyncExternalStore(subscribeFiles, read, read);
}

/** The files of several projects at once (⌘P). Each list is asked for when it
 *  is first needed and joins when it lands. */
export function useFileRoots(roots: readonly string[]): readonly { root: string; files: readonly string[]; known: boolean; failed: boolean }[] {
  const key = roots.join('\n');
  const [, redraw] = useState(0);
  const [asked, setAsked] = useState<ReadonlyMap<string, boolean>>(new Map());
  useEffect(() => subscribeFiles(() => redraw((n) => n + 1)), []);
  useEffect(() => {
    if (!key) return;
    for (const root of key.split('\n')) void loadFiles(root).then((ok) => setAsked((prev) => new Map(prev).set(root, ok)));
  }, [key]);
  const lists = roots.map((root) => fileLists.get(root));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the lists themselves are the dependencies, and their number is that of the roots in `key`
  return useMemo(() => (key ? key.split('\n').map((root, i) => ({ root, files: lists[i] ?? NO_FILES, known: asked.has(root) || !!lists[i], failed: asked.get(root) === false && !lists[i] })) : []), [key, asked, ...lists]);
}

/** The history alone, with its own search rule and filters (HISTORY-03, -04). */
export function historyCandidates(index: NewTabIndex, query: string, by: { kind: HistoryRowKind | undefined; range: HistoryRange }): NewTabCandidate[] {
  return findHistoryRows(index.sources.history, { query, kind: by.kind, range: by.range }).map((row) => ({ key: `history:${row.id}`, kind: 'history', row }));
}

// ── The file changed last ───────────────────────────────────────────────────

const latestKey = (projectPath: string) => `topics:latest-file:${projectPath}`;

/** Kept per project on the device: the row is there in the first frame, and the
 *  answer of the server only corrects it. */
function keptLatest(projectPath: string | undefined): LatestFile | undefined {
  if (!projectPath) return undefined;
  try {
    const kept = JSON.parse(localStorage.getItem(latestKey(projectPath)) ?? 'null') as LatestFile | null;
    return typeof kept?.path === 'string' && typeof kept.at === 'number' ? kept : undefined;
  } catch { return undefined; }
}

function useLatestFile(projectPath: string | undefined): LatestFile | null | undefined {
  const [read, setRead] = useState<{ of: string; file: LatestFile | null } | null>(null);
  useEffect(() => {
    if (!projectPath) return;
    let gone = false;
    request<{ latest: LatestFile | null }>(`/files/flat?path=${encodeURIComponent(projectPath)}&maxFiles=${FILES_MAX}&latest=1`).then(({ latest }) => {
      if (gone || latest === undefined) return;
      setRead({ of: projectPath, file: latest });
      try {
        if (latest) localStorage.setItem(latestKey(projectPath), JSON.stringify(latest));
        else localStorage.removeItem(latestKey(projectPath));
      } catch { /* storage denied: read again next time */ }
    }).catch(() => { /* no row: the page works without it */ });
    return () => { gone = true; };
  }, [projectPath]);
  const kept = useMemo(() => keptLatest(projectPath), [projectPath]);
  return read && read.of === projectPath ? read.file : kept;
}

// ── The pages of Topics ─────────────────────────────────────────────────────

/** What opens a page: a form in its home, or a tab of its own. */
export const NEW_TAB_PLACES = {
  notifications: { home: 'notifications', label: 'settings.section.notifications' },
  appearance: { home: 'appearance', label: 'settings.section.appearance' },
  quota: { home: 'quota', label: 'home.quota' },
  providers: { home: 'providers', label: 'home.providers' },
  tools: { home: 'tools', label: 'home.tools' },
  calendar: { home: 'calendar', label: 'home.calendar' },
  machines: { home: 'machines', label: 'home.machines' },
  plan: { home: 'plan', label: 'settings.section.plan' },
  board: { page: 'board', label: 'newTab.place.board' },
  automations: { page: 'automations', label: 'newTab.place.automations' },
  agents: { page: 'agents', label: 'newTab.place.agents' },
  system: { page: 'system-page', label: 'newTab.place.system' },
  homeFiles: { page: 'home-files', label: /mac/i.test(globalThis.navigator?.platform ?? '') ? 'homeFiles.open.mac' : 'homeFiles.open.other' },
} as const;
export type NewTabPlaceId = keyof typeof NEW_TAB_PLACES;
/** Pages of the hub: where it never answered they do not exist (HUBBR-04). */
const HUB_PLACES: ReadonlySet<string> = new Set(['automations', 'agents', 'system'] satisfies NewTabPlaceId[]);

export function useNewTabProjects(own: string | undefined): NewTabProject[] {
  const topics = useTopics();
  const workspace = useWorkspaceProjects();
  const roots = useProjectRoots();
  const names = useProjectNames();
  const tree = useSidebarFolders();
  return useMemo(() => { void names; return newTabProjectPaths({
    own, workspace, chats: Object.values(topics),
    windows: Object.keys(usePaneStore.getState().panes).flatMap((id) => (isProjectPaneId(id) ? getProjectPathFromPaneId(id) ?? [] : [])),
    rootOf: (path) => resolveProjectRoot(path, roots),
    isHidden: isTaskWorkspacePath,
  }).map((path) => {
    const at = tree.items.find((i) => i.key === projectItemKey(path))?.folderId;
    return { path, name: familyLabelForPath(path), ...(at ? { folder: folderPathLabel(tree.folders, at) } : {}) };
  }); }, [topics, workspace, own, roots, names, tree]);
}

export function useNewTabIndex({ projectPath, seatPaneId, canConvert }: {
  projectPath: string | undefined;
  /** The tab that asks never proposes itself. */
  seatPaneId: string | undefined;
  canConvert: boolean;
}): { index: NewTabIndex; projects: NewTabProject[]; /** `null`: not known yet. */ agents: readonly TerminalAgentType[] | null; /** `undefined`: not known yet; `null`: there is none. */ latest: LatestFile | null | undefined; scriptsKnown: boolean } {
  const tr = useT();
  const topics = useTopics();
  const panes = usePaneStore((s) => s.panes);
  const visits = useSyncExternalStore(subscribeSites, pagesSnapshot, pagesSnapshot);
  const { closedTabs } = useClosedTabs();
  const files = useProjectFiles(projectPath);
  const { scripts, ready } = useDetectedScripts(projectPath ?? '');
  const projects = useNewTabProjects(projectPath);
  const tree = useSidebarFolders();
  const folders = useMemo(() => tree.folders.map((f) => ({ id: f.id, name: f.name, inside: folderPathLabel(tree.folders, f.parentId) })), [tree]);
  const agents = useInstalledAgents();
  const actions = useFieldActions(seatPaneId);
  const latest = useLatestFile(projectPath);

  const roots = useProjectRoots();
  const chats = useMemo(() => Object.values(topics)
    .filter((t) => !t.subagentOf)
    .map((t) => ({ id: t.id, name: t.name, at: Date.parse(t.updatedAt) || 0, projectPath: t.projectPath && resolveProjectRoot(t.projectPath, roots) })), [topics, roots]);
  const tabs = useMemo(() => Object.values(panes)
    .filter((p) => p.type === 'browser' && p.id !== seatPaneId && isRealUrl(p.url))
    .map((p) => ({ paneId: p.id, title: p.title ?? '', url: p.url! })), [panes, seatPaneId]);
  const projectNames = useProjectNames();
  const history = useMemo(() => { void projectNames; return buildHistoryRows({ closedTabs, pages: visits }); }, [closedTabs, visits, projectNames]);
  const hub = useHubEverRead();
  const words = useMemo(() => {
    const list = (key: string) => tr(key).split(',');
    return {
      history: list('newTab.words.history'),
      project: list('newTab.words.project'),
      places: Object.entries(NEW_TAB_PLACES).filter(([id]) => (hub || !HUB_PLACES.has(id))
        // Only in the app on the computer that holds them: elsewhere the server refuses (HOME-FILE-02).
        && (id !== 'homeFiles' || revealOffered(shellKind, serverHttpBase()))).map(([id, p]): NewTabPlace => ({ id, words: [tr(p.label), ...list(`newTab.words.${id}`)] })),
    };
  }, [tr, hub]);

  const index = useMemo(() => indexNewTab({
    chats, projects, folders, files, scripts, tabs, visits, history, projectPath, canConvert,
    places: words.places, historyWords: words.history, projectWords: words.project, slashCommands: COMMANDS,
    actions,
    // «Claude» alone is what people call Claude Code, and «Kimi» Kimi Code.
    agents: (agents ?? []).map((id) => ({ id, words: [id, TERMINAL_AGENT_LABELS[id], id.replace(/-code$/, '')] })),
  }), [chats, projects, folders, files, scripts, tabs, visits, history, projectPath, canConvert, words, agents, actions]);
  return { index, projects, agents, latest, scriptsKnown: ready || !projectPath };
}
