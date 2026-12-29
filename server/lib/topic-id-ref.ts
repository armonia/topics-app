/**
 * A chat named by the first 8 characters of its id: what `topic:3d82e9af` says
 * of itself, and what agents quote, like a card's short id (`task-id-prefix.ts`).
 */
import type { Database } from "bun:sqlite";

const SHORT_TOPIC_ID = /^[0-9a-f]{8}$/i;

/**
 * The full ids a short reference stands for. A reference that is a chat's id, or
 * that is not 8 hex characters, stands for itself only; one that starts no chat
 * too, so the caller's own not-found path answers.
 */
export function topicIdsForRef(db: Database, ref: string): string[] {
  if (!SHORT_TOPIC_ID.test(ref)) return [ref];
  const rows = db.query("SELECT id FROM topics WHERE id = ? OR id LIKE ? ORDER BY created_at DESC, id")
    .all(ref, `${ref}%`) as { id: string }[];
  if (rows.some((r) => r.id === ref) || rows.length === 0) return [ref];
  return rows.map((r) => r.id);
}
