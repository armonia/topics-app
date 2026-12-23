import type { Database } from "bun:sqlite";
import { MIRROR_KEY_PREFIX } from "../services/task-dispatcher-support";

export const NODE_RUN_CREATE_REFUSAL = {
  error: "create_task is not available in a run on a node: this node's board is not the primary's, so the card would exist only here and never reach the board you are working for. Do NOT recreate it. Put the follow-up in your delivery comment (what to open, on which machine, why) and the reviewer opens the card on the primary.",
  code: "node_run_cannot_create_card",
} as const;

/** Is this topic the one a node mirror card (`node-run:`) is bound to? Then a card born from it is lost to the primary. */
export function topicIsNodeRun(db: Database, topicId: string | null | undefined): boolean {
  if (!topicId) return false;
  return !!db.prepare(
    `SELECT 1 FROM tasks WHERE assigned_topic_id = ? AND claude_task_id LIKE '${MIRROR_KEY_PREFIX}%' AND COALESCE(archived, 0) = 0 LIMIT 1`,
  ).get(topicId);
}
