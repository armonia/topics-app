/**
 * The topic a browser context belongs to. Chat panes use the FULL topic id as
 * their contextId (`resolveContextIdForTopic` -> `browserState?.contextId ??
 * topic.id`), older panes the 8-char session-key prefix: both resolve with an
 * indexed lookup. The table scan stays only as the last resort (a contextId
 * saved in `browserState`, a non-standard session key), and before this lookup
 * a chat pane paid it on every navigation: a full read of ~11k rows.
 */
import type { Topic } from "../types";

export interface BrowserContextTopicLookup {
  getTopicById(id: string): Topic | null;
  getTopicBySessionKey(sessionKey: string): Topic | null;
  loadTopics(): { topics: Record<string, Topic> };
}

export function resolveTopicForBrowserContext(contextId: string, lookup: BrowserContextTopicLookup): Topic | null {
  const byId = lookup.getTopicById(contextId);
  if (byId) return byId;
  const byKey = lookup.getTopicBySessionKey("topic:" + contextId);
  if (byKey && byKey.id.slice(0, 8) === contextId) return byKey;
  const topics = Object.values(lookup.loadTopics().topics);
  return topics.find(t => t.browserState?.contextId === contextId)
    ?? topics.find(t => t.id.slice(0, 8) === contextId)
    ?? null;
}
