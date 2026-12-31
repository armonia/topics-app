/**
 * A CARD CLOSED (done or archived): the one notice every road that closes a card gives, and where a card's
 * evidence lives. Kept free of heavy imports: the task service calls it, the cleanup (`card-close-cleanup.ts`) listens.
 *
 * The listener is per database, so a server (or a test) that arms none closes cards and removes nothing.
 */
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { resolveAppDataDir } from "../../scripts/lib/state/data-dir";

/** Screenshots, comparisons, frames and temporary files of a card. Under `media/`, so they can be attached as they are. */
export const cardEvidenceDir = (taskId: string, dataDir: string = resolveAppDataDir()): string =>
  join(dataDir, "media", "card-evidence", taskId);

/** Where the files a card still points at are moved before its evidence folder goes. */
export const cardAttachmentsDir = (taskId: string, dataDir: string = resolveAppDataDir()): string =>
  join(dataDir, "media", "card-attachments", taskId);

/** The same folder for a chat: removed when the chat is archived (`chat-evidence.ts`). */
export const chatEvidenceDir = (topicId: string, dataDir: string = resolveAppDataDir()): string =>
  join(dataDir, "media", "chat-evidence", topicId);

/** Where the files an archived chat still shows are moved before its evidence folder goes. */
export const chatAttachmentsDir = (topicId: string, dataDir: string = resolveAppDataDir()): string =>
  join(dataDir, "media", "chat-attachments", topicId);

const chatListeners = new WeakMap<Database, (topicId: string) => void>();

export function onChatArchived(db: Database, listener: (topicId: string) => void): void {
  chatListeners.set(db, listener);
}

/** Never throws: archiving a chat must not fail because of what happens to its folder. */
export function announceChatArchived(db: Database, topicId: string): void {
  try { chatListeners.get(db)?.(topicId); } catch (err) { console.warn("[chat-archive] listener failed", err); }
}

const listeners = new WeakMap<Database, (taskId: string) => void>();

export function onTaskClosed(db: Database, listener: (taskId: string) => void): void {
  listeners.set(db, listener);
}

/** Never throws: closing a card must not fail because of what happens to its folders. */
export function announceTaskClosed(db: Database, taskId: string): void {
  try { listeners.get(db)?.(taskId); } catch (err) { console.warn("[card-close] listener failed", err); }
}
