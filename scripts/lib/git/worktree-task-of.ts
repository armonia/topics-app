import type { Database } from "bun:sqlite";
import type { TaskStatus as GcTaskStatus } from "../../../shared/board";

type Row = { id?: string; status?: string; archived?: number } | undefined;

/**
 * The card a worktree row belongs to: worktree -> topic -> task, else the
 * latest non-discarded attempt that used it.
 *
 * A card sent back to `todo` has its `assigned_topic_id` cleared by release():
 * through the topic alone its worktree read as an orphan, and the sweep freed
 * it (row gone, branch kept) between two turns, so the next attempt restarted
 * from main. 110 of 111 worktree changes in 48 h (2026-12-13).
 */
export function taskOfWorktree(
  db: Database,
  worktreeId: string,
): { taskId: string; status: GcTaskStatus; archived: boolean } | { taskId: null } {
  const topic = db.prepare("SELECT id FROM topics WHERE worktree_id = ? LIMIT 1").get(worktreeId) as { id?: string } | undefined;
  let t: Row = topic?.id
    ? db.prepare("SELECT id, status, archived FROM tasks WHERE assigned_topic_id = ? LIMIT 1").get(topic.id) as Row
    : undefined;
  if (!t?.id) {
    try {
      t = db.prepare(
        "SELECT t.id, t.status, t.archived FROM task_attempts a JOIN tasks t ON t.id = a.task_id " +
        "WHERE a.worktree_id = ? AND a.state <> 'discarded' ORDER BY a.created_at DESC LIMIT 1",
      ).get(worktreeId) as Row;
    } catch { t = undefined; } // table absent on old hosts
  }
  if (!t?.id) return { taskId: null };
  return { taskId: t.id, status: (t.status ?? "todo") as GcTaskStatus, archived: !!t.archived };
}
