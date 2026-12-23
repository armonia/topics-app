import type { Database } from "bun:sqlite";
import type { createTasksShared } from "./shared";
import { TaskServiceError } from "./shared";

/** The walks up and down the parent chain that the status methods need. */
export function createTaskTree(db: Database, shared: ReturnType<typeof createTasksShared>) {
  const { getTaskRow, isParentAlive } = shared;

  /**
   * True when `taskId` is one of the calling agent's own checklist steps. There
   * are two ways, and both are needed:
   *
   *  a) STRICT DESCENDANT of a task assigned to `topicId`: covers the steps a
   *     PERSON adds under the agent's task (no agent provenance, but they are
   *     still its checklist);
   *  b) TASK WITH A PARENT that `topicId` CREATED (`created_by_topic_id`,
   *     migration 093): covers the case where the live link is gone.
   *
   * Why (b): (a) alone measures ownership on `assigned_topic_id`, which is
   * DISPATCH state and lives as long as the dispatch, not as long as the turn.
   * The dispatcher clears it on every requeue/park (`release`) and rewrites it
   * to ANOTHER topic on re-dispatch, while the agent's turn keeps running:
   * measured on 11/08, the agent closed two steps and then got 409 on all the
   * others, delivering with the checklist open (and a task with open children
   * cannot be approved). Provenance is a historical fact: it never changes.
   *
   * STRICT in both ways: the assigned task does not match (a), and (b) requires
   * `parent_task_id IS NOT NULL`, so the agent can close neither its own
   * deliverable nor a top-level task it created.
   */
  function isOwnStep(taskId: string, topicId: string): boolean {
    const own = db.prepare(
      "SELECT 1 FROM tasks WHERE id = ? AND parent_task_id IS NOT NULL AND created_by_topic_id = ?",
    ).get(taskId, topicId);
    if (own) return true;
    const r = db.prepare(
      `WITH RECURSIVE anc(id, parent, topic) AS (
         SELECT id, parent_task_id, assigned_topic_id FROM tasks WHERE id = ?
         UNION ALL
         SELECT t.id, t.parent_task_id, t.assigned_topic_id
           FROM tasks t JOIN anc a ON t.id = a.parent
       )
       SELECT COUNT(*) AS c FROM anc WHERE topic = ? AND id != ?`,
    ).get(taskId, topicId, taskId) as any;
    return (r?.c ?? 0) > 0;
  }

  /** `taskId` and every card under it, any depth: what one `archive()` call takes down. */
  function descendantIds(taskId: string): string[] {
    return (db.prepare(
      `WITH RECURSIVE subtree(id) AS (
         SELECT id FROM tasks WHERE id = ?
         UNION ALL
         SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id
       )
       SELECT id FROM subtree`,
    ).all(taskId) as Array<{ id: string }>).map((r) => r.id);
  }

  // Re-parenting. At creation the walk is unnecessary (a fresh id can never be
  // an ancestor of an existing row); MOVING an existing task can close a loop:
  // nest A under its own child and the pair disappears from the board, because
  // `rootsOnly` shows neither and the detail tree recurses forever.
  function assertParentValid(taskId: string, parentId: string): void {
    const self = getTaskRow(taskId);
    const parent = getTaskRow(parentId);
    if (!self) throw new TaskServiceError("not_found", `task ${taskId} not found`);
    if (!parent || parent.project_id !== self.project_id || !isParentAlive(parent)) {
      // Same not_found shape as the create-side guard: no cross-board probing.
      throw new TaskServiceError("not_found", `parent task ${parentId} not found`);
    }
    if (parentId === taskId) {
      throw new TaskServiceError("invalid_input", "a task cannot be its own parent");
    }
    let cur: string | null = parent.parent_task_id ?? null;
    for (let hops = 0; cur && hops < 100; hops++) {
      if (cur === taskId) throw new TaskServiceError("invalid_input", "parent chain would form a cycle");
      cur = (getTaskRow(cur)?.parent_task_id ?? null) as string | null;
    }
  }

  return { isOwnStep, descendantIds, assertParentValid };
}
