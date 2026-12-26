import type { Database } from "bun:sqlite";

/** Was this session's chat deleted for good? False on a database without the table. */
export function isDeletedChat(db: Pick<Database, "query">, sessionKey: string): boolean {
  try {
    return db.query("SELECT 1 FROM deleted_chats WHERE session_key = ? LIMIT 1").get(sessionKey) != null;
  } catch {
    return false;
  }
}
