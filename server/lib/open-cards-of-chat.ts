/**
 * DOES THIS CHAT STILL HAVE A CARD RUNNING THAT WILL WAKE IT?
 *
 * Read from the board itself: the in-memory registry (`card-outcome-registry`)
 * only knows the cards whose frame went by since the server started, so after a
 * restart a chat waiting on its own cards was nudged «objective still open».
 *
 * The opener is the one `card-outcome-wake` wakes (`origin_topic_id`, else
 * `created_by_topic_id`). A card the chat works itself owes it no wake.
 */
import type { Database } from "bun:sqlite";

export function hasOpenCardOf(db: Database, topicId: string): boolean {
  try {
    return !!db
      .query(
        `SELECT 1 FROM tasks
          WHERE COALESCE(origin_topic_id, created_by_topic_id) = ?1
            AND status IN ('todo', 'in_progress') AND archived = 0
            AND COALESCE(dispatch_state, '') <> 'failed'
            AND COALESCE(assigned_topic_id, '') <> ?1
          LIMIT 1`,
      )
      .get(topicId);
  } catch (err) {
    // A board that cannot be read claims nothing: the goal behaves as without cards.
    // Said out loud: a broken query would otherwise bring the nudges back in silence.
    console.warn(`[goal-loop] the open cards of chat ${topicId} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
