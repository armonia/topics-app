import { isClientFolder, isClientToken } from "../usage/hub-project-budget";
import { bridgeIdsOfTopic } from "../services/bridge-topic-map";

/** What the dispatcher knows about a chat that is running a turn. */
export interface ChatFacts { sessionKey: string; projectPath?: string | null; topicId?: string | null }

/**
 * Whether a chat belongs to a client. The folder alone is not enough: every
 * chat of one always-on agent runs in that agent's home, so a client's chat is
 * also recognised by the hub's `match` strings against its session key and
 * against the Discord channel and thread ids the bridge's stable topic map
 * holds for its topic id (never by title: titles are cut and change).
 */
export function isClientChat(chat: ChatFacts, ids: (ref: string) => string[] = bridgeIdsOfTopic): boolean {
  if (isClientFolder(chat.projectPath)) return true;
  if (isClientToken(chat.sessionKey)) return true;
  try {
    return [chat.topicId, chat.sessionKey].some((ref) => !!ref && ids(ref).some((id) => isClientToken(id)));
  } catch { return false; }
}
