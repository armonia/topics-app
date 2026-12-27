/**
 * The number of files open inside each project window, read by the project's
 * tab (LAYOUT-TABS-02). The files are tabs of that window, state the outer tab
 * bar cannot see, so the window writes the number here on every change of its
 * panes. A project whose window never mounted has no number, not a zero.
 */
import { useSyncExternalStore } from 'react';
import type { Pane } from '../types';

const openByProject = new Map<string, number>();
const readers = new Set<() => void>();

function subscribe(onChange: () => void): () => void {
  readers.add(onChange);
  return () => { readers.delete(onChange); };
}

/** One per path: a file open in two places is one file. */
export function reportProjectOpenFiles(projectPath: string, panes: readonly Pick<Pane, 'type' | 'filePath'>[]): void {
  const count = new Set(panes.filter((p) => p.type === 'file' && p.filePath).map((p) => p.filePath)).size;
  if (openByProject.get(projectPath) === count) return;
  openByProject.set(projectPath, count);
  readers.forEach((onChange) => onChange());
}

export function useProjectOpenFiles(projectPath: string): number {
  const read = () => openByProject.get(projectPath) ?? 0;
  return useSyncExternalStore(subscribe, read, read);
}
