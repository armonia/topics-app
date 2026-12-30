/**
 * WHAT A FILE, A FOLDER OR A TERMINAL PANE LENDS TO ITS TAB (TABSHEET-03).
 *
 * The twin of `browserPaneChrome` for the panes that keep a state of their own
 * the tab's sheet acts on (the text not saved, the folder in front, the wrap
 * switch). The pane publishes; only the sheet and the path field of that tab
 * read. No entry means the pane is not mounted, and what needs it is not offered.
 */
import { useSyncExternalStore } from 'react';
import { createKeyedListeners } from '../lib/keyedListeners';

export interface FilePaneChrome {
  kind: 'file';
  projectPath: string;
  dirty: boolean;
  save: () => void;
  /** Absent where the drawn content does not wrap (an image, a preview). */
  wrap?: { on: boolean; toggle: () => void };
}

export interface FolderPaneChrome {
  kind: 'folder';
  /** The folder on screen, absolute; '' while the first read is in flight. */
  folder: string;
  home: string;
  /** Folders right inside it, for the path field's suggestions. */
  children: string[];
  go: (path: string) => void;
  newFile: () => void;
  newFolder: () => void;
  systemFiles: { on: boolean; toggle: () => void };
  find: () => void;
}

export interface TerminalPaneChrome {
  kind: 'terminal';
  /** All the text the terminal holds, history included. Read from the pane:
   *  the server's own copy is for agents alone (it answers 401 to a person). */
  output: () => string;
}

export type PaneSheetChrome = FilePaneChrome | FolderPaneChrome | TerminalPaneChrome;

const entries = new Map<string, PaneSheetChrome>();
const listeners = createKeyedListeners<string>();

export function publishPaneSheetChrome(paneId: string, chrome: PaneSheetChrome): void {
  entries.set(paneId, chrome);
  listeners.emit(paneId);
}

export function retirePaneSheetChrome(paneId: string): void {
  if (entries.delete(paneId)) listeners.emit(paneId);
}

export function getPaneSheetChrome(paneId: string): PaneSheetChrome | undefined {
  return entries.get(paneId);
}

export function usePaneSheetChrome(paneId: string | undefined): PaneSheetChrome | undefined {
  return useSyncExternalStore(
    (fn) => (paneId ? listeners.subscribe(paneId, fn) : () => {}),
    () => (paneId ? entries.get(paneId) : undefined),
    () => undefined,
  );
}
