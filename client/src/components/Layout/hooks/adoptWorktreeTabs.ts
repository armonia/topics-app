/**
 * The tabs of a project window that was open on a worktree move into the
 * window of the project the worktree belongs to. Nothing is closed: the saved
 * record of the folder is merged into the project's, and a project window
 * already mounted is told to take the tabs in.
 */
import type { Pane } from '../../../types';
import { createPaneId, saveProjectLayoutLocalOnly } from '../../../state/pane/adapters';
import { forgetProjectPersistence, storageKey, type PersistedTabState } from './projectPersistence';

export const ADOPT_TABS_EVENT = 'topics:adopt-project-panes';

export interface AdoptTabsDetail {
  projectPath: string;
  panes: Pane[];
}

function readTabs(projectPath: string): PersistedTabState | null {
  try {
    const raw = localStorage.getItem(storageKey(projectPath));
    return raw ? (JSON.parse(raw) as PersistedTabState) : null;
  } catch {
    return null;
  }
}

/** Union of two saved tab records: the project's own tabs first, no id twice. */
export function mergeTabStates(project: PersistedTabState | null, folder: PersistedTabState): PersistedTabState {
  const own = project?.nonChatPanes ?? [];
  const ids = new Set(own.map((p) => p.id));
  const chats = [...new Set([...(project?.openChatTopicIds ?? []), ...(folder.openChatTopicIds ?? [])])];
  return {
    ...project,
    nonChatPanes: [...own, ...(folder.nonChatPanes ?? []).filter((p) => !ids.has(p.id))],
    openChatTopicIds: chats,
  };
}

export function adoptWorktreeTabs(folder: string, projectPath: string): void {
  const saved = readTabs(folder);
  if (!saved) return;
  saveProjectLayoutLocalOnly(storageKey(projectPath), mergeTabStates(readTabs(projectPath), saved));
  const panes: Pane[] = [
    ...(saved.nonChatPanes ?? []),
    ...(saved.openChatTopicIds ?? []).map((topicId): Pane => ({
      id: createPaneId('chat', topicId), type: 'chat', topicId, title: 'Chat', preview: false,
    })),
  ];
  window.dispatchEvent(new CustomEvent<AdoptTabsDetail>(ADOPT_TABS_EVENT, { detail: { projectPath, panes } }));
  // The folder's window is still mounted for this commit: it must not write its record back.
  forgetProjectPersistence(folder);
}
