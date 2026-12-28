/**
 * The number of files open inside each project window, read by the project's
 * tab (LAYOUT-TABS-02). The files are tabs of that window, state the outer tab
 * bar cannot see, so a mounted window writes the number here on every change of
 * its panes. A window never mounted in this page is read from the tab record
 * the server syncs to every device.
 */
import { useSyncExternalStore } from 'react';
import type { Pane } from '../types';
import { projectPanesLocalKey, subscribeProjectPanes } from './pane/adapters/projectLayoutSync';

type FilePane = Pick<Pane, 'type' | 'filePath'>;

const openByProject = new Map<string, number>();
const readers = new Set<() => void>();

function subscribe(onChange: () => void): () => void {
  readers.add(onChange);
  const unsubscribeRecords = subscribeProjectPanes(onChange);
  return () => { readers.delete(onChange); unsubscribeRecords(); };
}

/** One per path: a file open in two places is one file. */
function countFiles(panes: readonly FilePane[]): number {
  return new Set(panes.filter((p) => p?.type === 'file' && p.filePath).map((p) => p.filePath)).size;
}

function recordedOpenFiles(projectPath: string): number {
  try {
    const raw = localStorage.getItem(projectPanesLocalKey(projectPath));
    const panes: unknown = raw ? (JSON.parse(raw) as { nonChatPanes?: unknown } | null)?.nonChatPanes : null;
    return Array.isArray(panes) ? countFiles(panes as FilePane[]) : 0;
  } catch {
    return 0;
  }
}

export function reportProjectOpenFiles(projectPath: string, panes: readonly FilePane[]): void {
  const count = countFiles(panes);
  if (openByProject.get(projectPath) === count) return;
  openByProject.set(projectPath, count);
  readers.forEach((onChange) => onChange());
}

export function useProjectOpenFiles(projectPath: string): number {
  const read = () => openByProject.get(projectPath) ?? recordedOpenFiles(projectPath);
  return useSyncExternalStore(subscribe, read, read);
}
