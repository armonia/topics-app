import type { Pane } from '../types';
import type { TabSheetActions } from '../components/Shared/tabSheetTypes';
import { getTerminalSessionFromPaneId } from '../state/pane/adapters';
import { startInlineRename } from '../state/inlineRename';
import { renameTerminalSession } from './terminalActions';

type Report = Parameters<typeof renameTerminalSession>[2];
type Translate = Parameters<typeof renameTerminalSession>[3];
type RenameActions = Pick<TabSheetActions, 'onRenameChat' | 'onRenameBrowser'>;

/** The in-place rename of a tab, apart from its column row's: one field at a time. */
export const tabRenameKey = (paneId: string): string => `tab:${paneId}`;

/** How a pane's new name is saved, or null when its name is not the person's to give. */
function renameSave(pane: Pane, actions: RenameActions, toast: Report, t: Translate): ((name: string) => void) | null {
  if (pane.type === 'terminal') {
    const sessionId = getTerminalSessionFromPaneId(pane.id);
    return sessionId ? (name) => renameTerminalSession(sessionId, name, toast, t) : null;
  }
  const { topicId } = pane;
  if (pane.type === 'chat' && topicId && actions.onRenameChat) return (name) => actions.onRenameChat?.(topicId, name);
  if (pane.type === 'browser' && actions.onRenameBrowser) return (name) => actions.onRenameBrowser?.(pane.id, name);
  return null;
}

export const canRenamePane = (pane: Pane, actions: RenameActions): boolean =>
  renameSave(pane, actions, { error: () => {} }, (key) => key) !== null;

/** Turns the pane's name into a field where the tab or the title writes it. */
export function startPaneRename(pane: Pane, actions: RenameActions, toast: Report, t: Translate): boolean {
  const save = renameSave(pane, actions, toast, t);
  if (!save) return false;
  startInlineRename(tabRenameKey(pane.id), save);
  return true;
}
