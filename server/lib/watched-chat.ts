/**
 * IS A PERSON LOOKING AT THIS CHAT RIGHT NOW?
 *
 * A turn an automatic wake opened refuses to wait for an answer (SUBAGENT-33).
 * When a window has the chat open at the moment the question is born, the panel
 * is shown all the same: the turn still ends (the ask-user leg still refuses),
 * the panel stays open on its row with its asker gone, and the click arrives as
 * a message of its own. A chat nobody has open keeps the question out of sight.
 *
 * Only a window that DECLARED the chat counts: a socket that never sent its open
 * set receives every delta (`ws-topic-routing.ts`), which says nothing about
 * what it shows.
 */
import type { ServerWebSocket } from "bun";
import type { WSData } from "../types";

export function chatIsOpenInAWindow(clients: Iterable<ServerWebSocket<WSData>> | undefined, topicId: string | undefined): boolean {
  if (!clients || !topicId) return false;
  for (const ws of clients) {
    if (ws.readyState !== 1) continue;
    const d = ws.data;
    if (d.openTopicIds?.has(topicId) || d.presenceTopicIds?.includes(topicId) || d.focusedTopicId === topicId) return true;
  }
  return false;
}
