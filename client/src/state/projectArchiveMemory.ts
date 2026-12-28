/**
 * What only this window knows about a project at the moment it is archived: the
 * tabs open at the top level and the split geometry of its windows. It travels
 * with the archive request and comes back with «Restore project», so it also
 * survives a reload or another device (PROJECT-16).
 */
import type { Topic } from '../types';
import type { ClosedTabRecord } from './pane/adapters/closedTabRecord';
import { createPaneId } from './pane/adapters';
import { layoutStorageKey } from '../components/Layout/hooks/projectPersistence';

export interface ProjectArchiveMemory {
  /** Top-level pane ids that belonged to the project: its own tab and its chats'. */
  tabs: string[];
  /** The project was on screen as a closed tab. */
  closedRow: boolean;
  /** Split geometry by folder, as stored: it lives on this device alone. */
  layouts: Record<string, string>;
}

export function rememberProject(
  folders: ReadonlySet<string>,
  openPaneIds: readonly string[],
  topics: Readonly<Record<string, Topic>>,
  closedTabs: readonly ClosedTabRecord[],
): ProjectArchiveMemory {
  const projectPanes = new Set([...folders].map((folder) => createPaneId('project', folder)));
  const layouts: Record<string, string> = {};
  for (const folder of folders) {
    const stored = localStorage.getItem(layoutStorageKey(folder));
    if (stored) layouts[folder] = stored;
  }
  return {
    tabs: openPaneIds.filter((id) => projectPanes.has(id) || folders.has(topics[id]?.projectPath ?? '')),
    closedRow: closedTabs.some((record) => projectPanes.has(record.pane.id)),
    layouts,
  };
}

/** Puts the geometry back, before any project window mounts. */
export function restoreLayouts(memory: ProjectArchiveMemory): void {
  for (const [folder, layout] of Object.entries(memory.layouts ?? {})) {
    try { localStorage.setItem(layoutStorageKey(folder), layout); } catch { /* private mode */ }
  }
}
