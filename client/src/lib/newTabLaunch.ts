/**
 * What a new tab turns into, and the one door that does it (NEWTAB-ARC-05).
 *
 * The page asks; `lib/newTabLauncher`, in the page's own chunk, answers with
 * what App lends it (`hooks/useNewTabLauncher`): a chat needs the topics, a
 * terminal the roster, and the row of tabs is App's. The page sits several
 * layers below, so both meet here instead of travelling down as props.
 */
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { CreateTopicRequest, Pane, Topic } from '../types';
import type { SendMessageOptions } from '../hooks/chatShared';
import type { TerminalOps } from '../hooks/appHookTypes';
import type { useToast } from '../components/Shared/Toast';
import type { useT } from '../hooks/useT';
import type { ClosedTabRecord } from '../state/pane/adapters';
import type { PastedImage } from './newTabDraft';
import type { ChatPicks } from './composerMemory';
import type { TerminalAgentType } from '../../../shared/terminal-session-types';

export type NewTabTarget =
  /** `text` is sent; `draft` only waits in the composer (a slash command). `picks`: who answers, when it was chosen here. */
  | { kind: 'chat'; projectPath?: string; text?: string; draft?: string; picks?: ChatPicks; images?: readonly PastedImage[]; filePath?: string }
  /** `command` is typed in the shell and run: the page decides when it may. */
  | { kind: 'terminal'; projectPath?: string; agent: TerminalAgentType; command?: string; title?: string;
      /** A folder that is no project: the shell starts there. */
      cwd?: string }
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
  /** The field stands over the page and is no tab: what is asked opens in one
   *  of its own, and this closes the field. */
  elsewhere?: () => void;
}

/** What the app lends to the new tab (`hooks/useNewTabLauncher`). */
export interface NewTabDeps {
  toast: ReturnType<typeof useToast>;
  tr: ReturnType<typeof useT>;
  skipPermissions: boolean;
  createTopic: (req: CreateTopicRequest) => Promise<Topic | null>;
  sendMessage: (sessionKey: string, content: string, options?: SendMessageOptions) => unknown;
  promoteDraft: (draftId: string, firstMessage: string, options?: SendMessageOptions) => Promise<void>;
  openProject: (projectPath: string) => void;
  /** `seed` runs on the draft's id before its composer reads its memory. */
  openNewChat: (seed?: (draftId: string) => void) => Promise<Topic | string | null>;
  reopenClosedTab: (record: ClosedTabRecord) => Promise<unknown> | void;
  settleOtherEmptyChats: (keepId?: string) => void;
  terminalOps: TerminalOps;
  showTerminal: (sessionId: string) => void;
  setOpenPanels: Dispatch<SetStateAction<string[]>>;
  setFocusedPanelId: Dispatch<SetStateAction<string | null>>;
  setDraftMeta: Dispatch<SetStateAction<Record<string, { projectPath?: string; createdAt?: string }>>>;
  focusChatInProject: (projectPath: string, topicId: string) => void;
  showTerminalInProject: (projectPath: string, sessionId: string) => void;
  openView: (projectPath: string, type: Pane['type']) => void;
  focusedPanelIdRef: RefObject<string | null>;
}

/** App's own commands the field runs by name, and its door for an address. */
export interface FieldDoors {
  themeMode: string;
  toggleTheme: () => void;
  openUrl: (url: string) => void;
}
let doors: () => FieldDoors = () => ({ themeMode: 'system', toggleTheme: () => {}, openUrl: () => {} });

export function provideFieldDoors(next: () => FieldDoors): void {
  doors = next;
}
export function fieldDoors(): FieldDoors {
  return doors();
}

let deps: (() => NewTabDeps) | null = null;

export function provideNewTabDeps(next: (() => NewTabDeps) | null): void {
  deps = next;
}
export function newTabDeps(): NewTabDeps {
  if (!deps) throw new Error('the app has not mounted yet');
  return deps();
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
