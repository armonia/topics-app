import type { Database } from "bun:sqlite";
import { TaskServiceError } from "./shared-constants";

/** `wait_source` of a wait the agent declared with `until_task_id`: it ends when that card does. */
export const WAIT_SOURCE_CARD = "card";

/**
 * Resolve the card a wait declares it is waiting for (`until_task_id`: a full id or its 8-char prefix).
 * Throws `invalid_input` when it cannot be a block: unknown or ambiguous, another project, the waiter
 * itself, archived, already done (nothing to wait for), parked in backlog (never starts), or blocked by the waiter (a two-card loop).
 * Free text never gets here: only the explicit field makes a block.
 */
export function resolveUntilCard(db: Database, waiterId: string, ref: string): string {
  const waiter = db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(waiterId) as { project_id: string | null } | null;
  if (!waiter) throw new TaskServiceError("not_found", `task ${waiterId} not found`);
  const id = ref.trim().toLowerCase();
  const hit = (id.length < 36
    ? db.prepare("SELECT * FROM tasks WHERE id LIKE ? || '%' AND id != ? LIMIT 2").all(id, waiterId)
    : db.prepare("SELECT * FROM tasks WHERE id = ? AND id != ?").all(id, waiterId)) as Array<Record<string, unknown>>;
  if (id.length < 8 || hit.length !== 1) throw new TaskServiceError("invalid_input", `until_task_id '${ref}' does not name exactly one other card`);
  const b = hit[0];
  if (b.project_id !== waiter.project_id) throw new TaskServiceError("invalid_input", `until_task_id '${ref}' is a card of another project`);
  if (b.archived === 1 || b.status === "done") throw new TaskServiceError("invalid_input", `card ${ref} is already closed: there is nothing to wait for, carry on`);
  // Parked in backlog = never dispatched: the waiter would wait forever. Same rule as `assertBlockerValid`
  // (a subtask has no column of its own, so it is exempt).
  if (b.status === "backlog" && !b.parent_task_id) throw new TaskServiceError("invalid_input", `card ${ref} is in backlog and will never start: move it to todo first, or do not wait for it`);
  if (b.blocked_by_task_id === waiterId) throw new TaskServiceError("invalid_input", `card ${ref} is blocked by this one: waiting for it would be a loop`);
  return b.id as string;
}

/**
 * A wait declared with `until_task_id` IS a block on that card: it becomes the card's `blocked_by_task_id`
 * and the wait is marked to end with it. The free-text reason stays as the note, nothing more.
 */
export function applyUntilCardBlocker(db: Database, waiterId: string, blockerId: string): void {
  const row = db.prepare("SELECT blocked_by_task_id FROM tasks WHERE id = ?").get(waiterId) as { blocked_by_task_id: string | null } | null;
  if (!row || (row.blocked_by_task_id && row.blocked_by_task_id !== blockerId)) return;
  db.prepare("UPDATE tasks SET blocked_by_task_id = ?, wait_source = ? WHERE id = ?").run(blockerId, WAIT_SOURCE_CARD, waiterId);
}

/**
 * The block closed: a card that waited on it by `until_task_id` is released with it (the block itself clears
 * by `isDispatchBlocked`, the wait would otherwise sit out its window). Any other wait keeps its window.
 */
export function releaseWaitsOnBlocker(db: Database, blockerId: string, ts: string): void {
  db.prepare(
    `UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, dispatch_deferred_until = NULL,
        wait_source = NULL, dispatch_state = 'queued', dispatch_error = NULL, updated_at = ?
      WHERE blocked_by_task_id = ? AND status = 'todo' AND archived = 0 AND wait_source = ?
        AND wait_reason IS NOT NULL AND wait_reason NOT LIKE 'mail-wait:%'`,
  ).run(ts, blockerId, WAIT_SOURCE_CARD);
}
