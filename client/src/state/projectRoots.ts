/**
 * The live `ProjectRootContext`: what `lib/projectRoot.ts` knows right now.
 * A module store so that pane routing, project windows and badges can ask
 * without a prop chain. `useProjectRootsSync` is its only writer.
 *
 * The roots are remembered in localStorage: the first frame places worktrees
 * before the server answers, and a folder deleted since keeps its project.
 */
import { useSyncExternalStore } from 'react';
import {
  buildProjectRootContext,
  resolveProjectFolder,
  resolveProjectRoot,
  type ProjectRootContext,
  type ProjectRootSources,
} from '../lib/projectRoot';

const STORAGE_KEY = 'topics-project-roots';
const MAX_REMEMBERED = 1000;

function readRemembered(): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

let context: ProjectRootContext | null = null;
let signature = '';
const listeners = new Set<() => void>();

export function getProjectRoots(): ProjectRootContext {
  if (!context) context = buildProjectRootContext({ remembered: readRemembered() });
  return context;
}

export function setProjectRootSources(sources: Omit<ProjectRootSources, 'remembered'>): void {
  const next = buildProjectRootContext({ ...sources, remembered: readRemembered() });
  const nextSignature = JSON.stringify(next);
  if (nextSignature === signature) return;
  signature = nextSignature;
  context = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(Object.entries(next.roots).slice(-MAX_REMEMBERED))));
  } catch { /* quota or private mode: the live context still works */ }
  for (const notify of listeners) notify();
}

export function subscribeProjectRoots(notify: () => void): () => void {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

/** The context as React state: a memo that asks `isInProject` depends on it. */
export function useProjectRoots(): ProjectRootContext {
  return useSyncExternalStore(subscribeProjectRoots, getProjectRoots, getProjectRoots);
}

/** The project folder a path belongs to (the path itself when it is one). */
export function projectRootOf(path: string): string {
  return resolveProjectRoot(path, getProjectRoots());
}

/** Same, for a folder that may sit inside a worktree (a terminal's cwd). */
export function projectFolderOf(path: string): string {
  return resolveProjectFolder(path, getProjectRoots());
}

/** Does a chat (or record) with this folder belong to the project window of `projectPath`? */
export function isInProject(path: string | null | undefined, projectPath: string): boolean {
  return !!path && (path === projectPath || projectRootOf(path) === projectPath);
}
