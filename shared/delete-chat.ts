/**
 * "Delete forever": what the server tells the confirmation dialog, and what it
 * answers when asked to do it. Shared by server and client.
 */

/** A general memory card whose recorded origin is one of this chat's engine sessions. */
export interface DeletionMemoryCard {
  storeId: string;
  /** Short name of the store, as the memory page says it. */
  store: string;
  file: string;
  name: string;
  description: string;
}

export interface DeletionPreview {
  topicId: string;
  name: string;
  messages: number;
  /** Cards still open that this chat works on: they stay, without it. */
  openCards: string[];
  childChats: number;
  turnRunning: boolean;
  /** Sub-agents with no chat of their own: their transcript goes with this one. */
  subagents: number;
  /** Of those, the ones still at work: while there is one, nothing can be deleted. */
  runningSubagents: number;
  /** Files go to the system's Trash; false where this machine has none. */
  trash: boolean;
  /** With none: they go to Topics' own Trash (`/api/removed-folders`), and only a person empties it. */
  ownTrash: boolean;
  memoryCards: DeletionMemoryCard[];
  /** Cards of this chat's memory folder with no recorded origin: none is proposed. */
  cardsWithoutOrigin: number;
  /** Engines that keep their own copy of the session, which Topics cannot remove. */
  unreachableEngines: string[];
  /** Single use: the delete request must carry it. */
  token: string;
}

/**
 * The files, asked apart (`GET …/deletion/files?token=`): finding who else
 * names them reads the whole database, so the confirmation opens first.
 */
export interface DeletionFiles {
  /** The files that will be removed. */
  files: DeletionFile[];
  /** Files of this chat that stay: somebody else uses them, or they cannot go. */
  sharedFiles: DeletionFile[];
}

export interface DeletionFile {
  name: string;
  /** Where it lies, from `~` when under home. */
  folder: string;
  /** Why it stays, when it is not that another chat or a card names it. */
  reason?: 'startup' | 'brokenLink';
}

/** The parts of a chat a deletion can fail on. */
export type DeletionPart =
  | 'turn'
  | 'transcript'
  | 'files'
  | 'memory'
  | 'memoryCards'
  | 'search'
  | 'database';

export interface DeletionFailure {
  part: DeletionPart;
  detail: string;
  /** Files only: how many went before it stopped, of how many. */
  gone?: number;
  total?: number;
}

/** What a deletion that stopped half way left behind. */
export interface DeletionOutcome {
  failures: DeletionFailure[];
  /** Parts already gone for good. */
  removed: DeletionPart[];
  /** Parts not tried: they are still there. */
  remaining: DeletionPart[];
  /** The chat was already closed: it is now among the archived ones. */
  archived: boolean;
}

export interface DeletionRequest {
  token: string;
  /** Only these cards are removed; none by default. */
  cards?: Array<{ storeId: string; file: string }>;
}
