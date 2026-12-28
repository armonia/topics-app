import type { Database } from "bun:sqlite";

/** A card in todo with nobody named takes the agent. Steps are a checklist.
 *  Twin of `assign_agent_in_todo` in `native/server-tasks/src/service/deps.rs`. */
export function assignAgentInTodo(db: Database, taskId: string): void {
  db.prepare(
    "UPDATE tasks SET assigned_to = 'agent' WHERE id = ? AND status = 'todo' AND parent_task_id IS NULL AND TRIM(COALESCE(assigned_to, '')) = ''",
  ).run(taskId);
}
