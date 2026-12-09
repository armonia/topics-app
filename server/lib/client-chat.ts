import { isClientFolder, isClientToken } from "../usage/hub-project-budget";
import { channelIdsOf } from "../services/channel-place";

/** What the dispatcher knows about a chat that is running a turn. */
export interface ChatFacts { sessionKey: string; projectPath?: string | null; name?: string | null }

/**
 * Whether a chat belongs to a client. The folder alone is not enough: every
 * chat of one always-on agent runs in that agent's home, so a client's chat is
 * also recognised by the hub's `match` strings against its session key and
 * against the Discord channel and thread ids the bridge holds for its title.
 */
export function isClientChat(chat: ChatFacts, ids: (name: string) => string[] = channelIdsOf): boolean {
  if (isClientFolder(chat.projectPath)) return true;
  if (isClientToken(chat.sessionKey)) return true;
  if (!chat.name) return false;
  try { return ids(chat.name).some((id) => isClientToken(id)); } catch { return false; }
}
