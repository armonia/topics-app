/**
 * What a new tab turns into, and the one door that does it (NEWTAB-ARC-05).
 *
 * The page asks; `useNewTabLauncher` (App level) answers, because a chat needs
 * the topics, a terminal needs the roster and the row of tabs is App's. The
 * page sits several layers below, inside a browser pane, so the launcher is
 * registered here instead of travelling down as a prop.
 */
import type { Pane } from '../types';
import type { ClosedTabRecord } from '../state/pane/adapters';
import type { TerminalAgentType } from '../../../shared/terminal-session-types';

export interface PastedImage { dataUrl: string; mimeType: string }

export type NewTabTarget =
  /** `text` is sent; `draft` only waits in the composer (a slash command). */
  | { kind: 'chat'; projectPath?: string; text?: string; draft?: string; images?: readonly PastedImage[]; filePath?: string }
  /** `command` is typed in the shell and run: the page decides when it may. */
  | { kind: 'terminal'; projectPath?: string; agent: TerminalAgentType; command?: string; title?: string }
  | { kind: 'file'; projectPath: string; path: string }
  /** A page of the project there is one of: Git, Files, its Board. */
  | { kind: 'view'; projectPath: string; type: Pane['type'] }
  | { kind: 'reopen'; record: ClosedTabRecord }
  /** The tab has done its work: what was asked for is open elsewhere. */
  | { kind: 'close' };

/** The tab that asks. */
export interface NewTabSeat {
  paneId: string;
  /** The project window it is in, when it is in one. */
  projectPath?: string;
  /**
   * Puts `pane` where the tab is, or takes the tab away. Absent for a tab of
   * the app's own row, which the launcher moves itself.
   */
  replace?: (pane: Pane | null) => void;
}

/** False when nothing changed: the tab keeps the field and the text. */
export type NewTabLauncher = (target: NewTabTarget, seat: NewTabSeat) => Promise<boolean>;

let launcher: NewTabLauncher | null = null;

export function registerNewTabLauncher(next: NewTabLauncher | null): void {
  launcher = next;
}

export async function launchNewTab(target: NewTabTarget, seat: NewTabSeat): Promise<boolean> {
  return launcher ? launcher(target, seat) : false;
}

/** Files asked of a project window that is not on screen yet: it takes them
 *  when it mounts (`useProjectFileOpen`). */
const waitingFiles = new Map<string, string>();

export function leaveFileForProject(projectPath: string, path: string): void {
  waitingFiles.set(projectPath, path);
}

export function takeFileForProject(projectPath: string): string | undefined {
  const path = waitingFiles.get(projectPath);
  waitingFiles.delete(projectPath);
  return path;
}
