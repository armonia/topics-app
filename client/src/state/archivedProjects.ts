/**
 * The folders of the archived `projects` rows, for the sidebar. A project is
 * archived by its row and not by its chats: an empty one has none to count.
 * Remembered in localStorage so a reload draws no row that is about to leave.
 * Writers: `useProjectRootsSync` (the server's list) and `useTopics` (the
 * gesture of this window, ahead of the announcement).
 *
 * It also holds the folders of the rows that are NOT archived: the sidebar must
 * not call a registered project archived just because its chats all are. And
 * the folders of the live rows created on purpose (`listed`), which hold their
 * own row before any window opens them (PROJECT-LISTED-01).
 */
import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'archived-projects';

function remembered(key: string): ReadonlySet<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : []);
  } catch { return new Set(); }
}

let current: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

export function getArchivedProjects(): ReadonlySet<string> {
  return current ??= remembered(STORAGE_KEY);
}

export function setArchivedProjects(paths: Iterable<string>): void {
  const next = new Set(paths);
  const prev = getArchivedProjects();
  if (next.size === prev.size && [...next].every((p) => prev.has(p))) return;
  current = next;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
  for (const l of listeners) l();
}

export function markProjectArchived(path: string, archived: boolean): void {
  const next = new Set(getArchivedProjects());
  if (archived) next.add(path); else next.delete(path);
  setArchivedProjects(next);
}

const LIVE_KEY = 'registered-projects';
let live: ReadonlySet<string> | null = null;

export function getRegisteredProjects(): ReadonlySet<string> {
  return live ??= remembered(LIVE_KEY);
}

export function setRegisteredProjects(paths: Iterable<string>): void {
  const next = new Set(paths);
  const prev = getRegisteredProjects();
  if (next.size === prev.size && [...next].every((p) => prev.has(p))) return;
  live = next;
  try { localStorage.setItem(LIVE_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
  for (const l of listeners) l();
}

export function useRegisteredProjects(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getRegisteredProjects, getRegisteredProjects);
}

const LISTED_KEY = 'listed-projects';
let listed: ReadonlySet<string> | null = null;

export function getListedProjects(): ReadonlySet<string> {
  return listed ??= remembered(LISTED_KEY);
}

export function setListedProjects(paths: Iterable<string>): void {
  const next = new Set(paths);
  const prev = getListedProjects();
  if (next.size === prev.size && [...next].every((p) => prev.has(p))) return;
  listed = next;
  try { localStorage.setItem(LISTED_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
  for (const l of listeners) l();
}

export function useListedProjects(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getListedProjects, getListedProjects);
}

const PATHS_KEY = 'registered-project-paths';
let paths: Readonly<Record<string, string>> | null = null;

/** Project id -> its directory, for who stores a project by id (a folder's icon). */
export function getProjectPaths(): Readonly<Record<string, string>> {
  if (paths) return paths;
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PATHS_KEY) ?? '{}');
    paths = raw && typeof raw === 'object' ? raw as Record<string, string> : {};
  } catch { paths = {}; }
  return paths;
}

export function setProjectPaths(next: Readonly<Record<string, string>>): void {
  const text = JSON.stringify(next);
  if (text === JSON.stringify(getProjectPaths())) return;
  paths = next;
  try { localStorage.setItem(PATHS_KEY, text); } catch { /* private mode */ }
  for (const l of listeners) l();
}

export function useProjectPaths(): Readonly<Record<string, string>> {
  return useSyncExternalStore(subscribe, getProjectPaths, getProjectPaths);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useArchivedProjects(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getArchivedProjects, getArchivedProjects);
}
