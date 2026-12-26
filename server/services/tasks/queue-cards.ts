/**
 * The narrow read of the dispatch queue (`TaskService.queueCards`): the fields
 * it decides on, with none of the hydration a board card carries.
 */
import type { Database } from "bun:sqlite";
import { readTaskWeight } from "../../../shared/board";
import type { QueueCard } from "../tasks-service-types";

interface QueueRow {
  id: string; project_id: string; text: string; status: string; priority: number; created_at: string;
  model: string | null; topics_routing: number | null; assigned_topic_id: string | null;
  dispatch_state: string | null; dispatch_error: string | null; dispatch_attempts: number | null;
  dispatch_deferred_until: string | null; dispatch_weight: string | null; blocked_by_task_id: string | null;
  reuse_blocker_context: number | null; parent_task_id: string | null; archived: number | null;
}

export function readQueueCards(db: Database, ids: string[]): QueueCard[] {
  if (ids.length === 0) return [];
  const rows = db.query(
    `SELECT id, project_id, text, status, priority, created_at, model, topics_routing, assigned_topic_id,
            dispatch_state, dispatch_error, dispatch_attempts, dispatch_deferred_until, dispatch_weight,
            blocked_by_task_id, reuse_blocker_context, parent_task_id, archived
       FROM tasks WHERE id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC`,
  ).all(JSON.stringify(ids)) as QueueRow[];
  return rows.map((r) => ({
    id: r.id,
    projectId: r.project_id,
    text: r.text,
    priority: r.priority,
    createdAt: r.created_at,
    model: r.model ?? null,
    topicsRouting: r.topics_routing == null ? null : !!r.topics_routing,
    assignedTopicId: r.assigned_topic_id ?? null,
    dispatchState: r.dispatch_state ?? null,
    dispatchError: r.dispatch_error ?? null,
    dispatchAttempts: r.dispatch_attempts ?? 0,
    dispatchDeferredUntil: r.dispatch_deferred_until ?? null,
    dispatchWeight: readTaskWeight(r.dispatch_weight),
    blockedByTaskId: r.blocked_by_task_id ?? null,
    reuseBlockerContext: !!r.reuse_blocker_context,
    queueable: r.status === "todo" && r.parent_task_id == null && !r.archived,
  }));
}
