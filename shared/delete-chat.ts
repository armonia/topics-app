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
  /** Attachments, voice notes and screenshots that will be removed. */
  files: number;
  /** Files another chat or a card also uses: they stay. */
  sharedFiles: number;
  childChats: number;
  turnRunning: boolean;
  memoryCards: DeletionMemoryCard[];
  /** Cards of this chat's memory folder with no recorded origin: none is proposed. */
  cardsWithoutOrigin: number;
  /** Engines that keep their own copy of the session, which Topics cannot remove. */
  unreachableEngines: string[];
  /** Single use: the delete request must carry it. */
  token: string;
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
}

export interface DeletionRequest {
  token: string;
  /** Only these cards are removed; none by default. */
  cards?: Array<{ storeId: string; file: string }>;
}
