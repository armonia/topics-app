import { ancestorSessionKeys } from "./subagent-store";

/**
 * Who a command belongs to, in its environment.
 *
 * `TOPICS_SESSION_KEY` is the chat that runs it, so a tool it starts can hand
 * work back to that chat. `TOPICS_PARENT_SESSION_KEYS` is every chat above it,
 * nearest first, comma-separated, absent when there is none: a tool that
 * refuses something to a chat has to refuse it to the sub-agents of that chat
 * too, and a child's own key says nothing about where it came from.
 */
export function commandSessionEnv(sessionKey: string, db: Parameters<typeof ancestorSessionKeys>[0] | null): Record<string, string> {
  const above = db ? ancestorSessionKeys(db, sessionKey) : [];
  return {
    TOPICS_SESSION_KEY: sessionKey,
    ...(above.length ? { TOPICS_PARENT_SESSION_KEYS: above.join(",") } : {}),
  };
}
