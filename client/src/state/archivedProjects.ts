/**
 * The folders of the archived `projects` rows, for the sidebar. A project is
 * archived by its row and not by its chats: an empty one has none to count.
 * Remembered in localStorage so a reload draws no row that is about to leave.
 * Writers: `useProjectRootsSync` (the server's list) and `useTopics` (the
 * gesture of this window, ahead of the announcement).
 */
import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'archived-projects';

function remembered(): ReadonlySet<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : []);
  } catch { return new Set(); }
}

let current: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

export function getArchivedProjects(): ReadonlySet<string> {
  return current ??= remembered();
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

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useArchivedProjects(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getArchivedProjects, getArchivedProjects);
}
