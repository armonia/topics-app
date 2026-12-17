/**
 * HOW MANY FILES EACH PROJECT HAS OPEN, for its tab (LAYOUT-USAB-04).
 *
 * The files are tabs inside the project's window, state that window owns: the
 * project tab lives in another bar and cannot read it. The window reports its
 * count here on every layout change (`useProjectPersistenceSave`, which already
 * runs then) and the tab reads it: one write per project, any number of
 * readers, no fetch. A project whose window has not mounted yet has no count,
 * and its tab shows no number rather than a zero that is not known.
 */
import { useSyncExternalStore } from 'react';
import type { Pane } from './pane/types';

const counts = new Map<string, number>();
const listeners = new Set<() => void>();

/** The files open in a window's panes: one per path, so a file and its diff are one file. */
export function countOpenFiles(panes: readonly Pick<Pane, 'type' | 'filePath'>[]): number {
  const paths = new Set<string>();
  for (const p of panes) if (p.type === 'file' && p.filePath) paths.add(p.filePath);
  return paths.size;
}

/** The project window says what it has open; readers are told only when the number changes. */
export function reportProjectOpenFiles(projectPath: string, panes: readonly Pick<Pane, 'type' | 'filePath'>[]): void {
  const n = countOpenFiles(panes);
  if (counts.get(projectPath) === n) return;
  counts.set(projectPath, n);
  listeners.forEach((cb) => cb());
}

/** The last count reported for a project, null while its window has not reported. */
export function projectOpenFiles(projectPath: string): number | null {
  return counts.get(projectPath) ?? null;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useProjectOpenFiles(projectPath: string): number | null {
  const read = () => projectOpenFiles(projectPath);
  return useSyncExternalStore(subscribe, read, read);
}
