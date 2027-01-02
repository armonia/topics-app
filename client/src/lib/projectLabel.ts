import { useSyncExternalStore } from 'react';
import { basename } from './path-utils';

/**
 * Display label for a workspace project path: the name the project is
 * registered with, else the folder's name (else the path itself, for one
 * `basename` cannot read).
 *
 * Every surface that shows a project name (sidebar, titles, history, command
 * palette, master strip, chat tab project chip, the bell) reads from here.
 * Don't reimplement the `.split('/').pop()` dance at a call site. A component
 * that must follow a rename calls `useProjectNames` and, when the label is
 * memoized, lists it among the dependencies.
 *
 * A server on Windows sends its paths with backslashes (a terminal's cwd,
 * seen in the bell on 05/11 as the whole `C:\Users\...` path): they count as
 * separators here too, so the label is the folder's name there as well.
 *
 * The names are fed by `boardProjectsStore` and kept on the device, so the
 * first frame after a reload already reads the last known one.
 *
 * Its own module on purpose: the bell's ledger is computed at boot, and
 * importing this from `buildSidebarItems` pulled the whole sidebar builder
 * into the first download (about 14 KB, measured on 22/11).
 */
export function getProjectLabel(projectPath: string): string {
  return names.byPath.get(keyOf(projectPath)) ?? folderName(projectPath);
}

/** The folder's own name, whatever the project is registered as: what tells two checkouts apart. */
export function folderName(projectPath: string): string {
  return basename(projectPath.replace(/\\/g, '/')) || projectPath;
}

/** `getProjectLabel` for a caller that only holds the board id. Undefined for a project with no name of its own. */
export function registeredNameOfBoard(boardId: string): string | undefined {
  return names.byBoard.get(boardId);
}

export interface NamedProject { projectId: string; name: string; path: string }

const KEY = 'topics:project-names';
const keyOf = (path: string): string => path.replace(/\\/g, '/').replace(/(.)\/+$/, '$1');

interface Names {
  list: NamedProject[];
  byPath: ReadonlyMap<string, string>;
  byBoard: ReadonlyMap<string, string>;
}

const index = (list: NamedProject[]): Names => ({
  list,
  byPath: new Map(list.filter((p) => p.path).map((p) => [keyOf(p.path), p.name])),
  byBoard: new Map(list.map((p) => [p.projectId, p.name])),
});

function kept(): NamedProject[] {
  try {
    const read: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? '[]');
    if (!Array.isArray(read)) return [];
    return read.filter((p): p is NamedProject => typeof p?.projectId === 'string' && typeof p.name === 'string' && typeof p.path === 'string');
  } catch {
    return [];
  }
}

let names = index(kept());
const listeners = new Set<() => void>();

/**
 * Takes the whole project index. Only a name that says more than the folder is
 * held: for a folder nobody registered the index answers with the folder's
 * name, with the board id appended when two folders share it, and neither is a
 * name to show here.
 */
export function setProjectNames(projects: readonly NamedProject[]): void {
  const list = projects
    .filter((p) => {
      const folder = p.path ? folderName(p.path) : '';
      return p.name !== folder && p.name !== `${folder} (${p.projectId})`;
    })
    .map(({ projectId, name, path }) => ({ projectId, name, path }));
  if (JSON.stringify(list) === JSON.stringify(names.list)) return;
  names = index(list);
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(list)); } catch { /* the names live for this window only */ }
  listeners.forEach((cb) => cb());
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
const snapshot = () => names;

/** Re-renders when a project's name changes. The value only serves as a memo dependency. */
export function useProjectNames(): object {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
