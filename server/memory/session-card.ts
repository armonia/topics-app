/** The card a session runs, if any: what a handoff addressed to a card is matched against (CTX-MEM-02). */
import type { Database } from "bun:sqlite";

export function cardIdForSession(db: Database, sessionKey: string): string | null {
  if (!sessionKey) return null;
  try {
    const topic = db.query("SELECT id FROM topics WHERE session_key = ? LIMIT 1").get(sessionKey) as { id?: string } | null;
    if (!topic?.id) return null;
    const direct = db.query("SELECT id FROM tasks WHERE assigned_topic_id = ? LIMIT 1").get(topic.id) as { id?: string } | null;
    if (direct?.id) return direct.id;
    const attempt = db.query("SELECT task_id FROM task_attempts WHERE topic_id = ? LIMIT 1").get(topic.id) as { task_id?: string } | null;
    return attempt?.task_id ?? null;
  } catch {
    return null;
  }
}
