/**
 * The tools a chat is limited to for its whole life (CHAT-FORK-06), written
 * with the chat by `POST /api/topics` and `POST /api/topics/:id/fork`
 * (table `chat_tool_limits`). Nothing changes a list afterwards.
 *
 * `readChatTools` is the ONE reading: the turn's tool policy, the fork, the
 * sub-agent routes and the projection of the topic all ask it.
 */
import type { Database } from "bun:sqlite";

/**
 * The only engine that holds a chat to its list. A limited chat is pinned to
 * this one: otherwise the resolver may pick another runtime (engine down,
 * model it does not run), where the turn would have every tool.
 */
export const LIMITED_CHAT_PROVIDER = "topics";

export function insertChatTools(db: Database, sessionKey: string, tools: readonly string[], createdAt: string): void {
  db.prepare(`INSERT INTO chat_tool_limits (session_key, tools, created_at) VALUES (?, ?, ?)`).run(sessionKey, JSON.stringify(tools), createdAt);
}

/** The tools this chat may use, or null for a chat with no limit. A list that cannot be read allows nothing, never everything. */
export function readChatTools(db: Pick<Database, "query">, sessionKey: string): string[] | null {
  const row = db.query(`SELECT tools FROM chat_tool_limits WHERE session_key = ?`).get(sessionKey) as { tools: string } | null;
  if (!row) return null;
  try {
    const list: unknown = JSON.parse(row.tools);
    return Array.isArray(list) ? list.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

/** The chats that have a list: the full snapshot asks `readChatTools` for these only, not once per topic. */
export function limitedChatKeys(db: Pick<Database, "query">): Set<string> {
  return new Set((db.query(`SELECT session_key FROM chat_tool_limits`).all() as Array<{ session_key: string }>).map((r) => r.session_key));
}

/** `tools` of a request: null when absent, undefined when it is not a list of names. */
export function requestedChatTools(raw: unknown): string[] | null | undefined {
  if (raw === undefined || raw === null) return null;
  return Array.isArray(raw) && raw.every((t) => typeof t === "string" && t.trim()) ? raw as string[] : undefined;
}
