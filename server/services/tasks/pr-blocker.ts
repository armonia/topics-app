import type { Database } from "bun:sqlite";
import { TaskServiceError } from "./shared-constants";

/**
 * A CARD WAITING FOR A PULL REQUEST (`blocked_by_pr`). `blocked_by_task_id` can only name a card, and a pull
 * request opened from a chat has none: a card that said "start after it lands" in words was dispatched anyway.
 * While the number is set the card is blocked like any other (`isDispatchBlocked`, the claim CAS). The
 * dispatcher looks at GitHub and ends the wait (`task-dispatcher-pr-gate.ts`).
 */

/** `wait_source` of a wait window declared while the card names a pull request: it ends with the merge. */
const WAIT_SOURCE_PR = "pr";

/** The field a card, its creation and its patch share. */
export interface PrWaitField {
  /** Pull request (by number, in the project's repository) the card waits to see merged.
   *  Absent on a card that waits for none: a list pays no bytes for it. null clears. */
  blockedByPr?: number | null;
}

/** The service's side of the wait. */
export interface PrWaitService<Card> {
  prWaiters(projectId: string): Array<{ taskId: string; pr: number }>;
  showPrWait(taskId: string): Card | null;
  endPrWait(args: { taskId: string; outcome: "merged" | "closed" | "missing"; successor?: number | null }): Card | null;
}

export function prWaitNote(pr: number): string {
  return `Aspetta l'unione della PR #${pr}`; // allow-italian: the note on the card
}

export function assertPrNumber(pr: number): number {
  if (!Number.isInteger(pr) || pr <= 0) throw new TaskServiceError("invalid_input", `blocked_by_pr must be a pull request number, received "${pr}"`);
  return pr;
}

/** A queued card shows why it does not move. Idempotent; a card that names no pull request is left alone. */
export function paintPrWait(db: Database, taskId: string): boolean {
  const row = db.prepare("SELECT blocked_by_pr AS pr, status, dispatch_state AS state, dispatch_error AS note FROM tasks WHERE id = ?")
    .get(taskId) as { pr: number | null; status: string; state: string | null; note: string | null } | null;
  if (!row?.pr || row.status !== "todo" || (row.state === "waiting" && row.note === prWaitNote(row.pr))) return false;
  db.prepare("UPDATE tasks SET dispatch_state = 'waiting', dispatch_error = ? WHERE id = ?").run(prWaitNote(row.pr), taskId);
  return true;
}

/** A window opened by `wait_for_condition` on a card that names a pull request belongs to that wait. */
export function tieWaitToPr(db: Database, taskId: string): void {
  db.prepare("UPDATE tasks SET wait_source = ? WHERE id = ? AND blocked_by_pr IS NOT NULL").run(WAIT_SOURCE_PR, taskId);
}

/**
 * The wait is over (merged, closed, or taken away). The card goes back to the queue, unless it also sits in a
 * wait window of its own (a time, a mail), which keeps running.
 */
export function clearPrBlocker(db: Database, taskId: string, ts: string): void {
  const free = `status = 'todo' AND dispatch_state = 'waiting' AND (wait_reason IS NULL OR wait_source = '${WAIT_SOURCE_PR}')`;
  db.prepare(
    `UPDATE tasks SET blocked_by_pr = NULL,
        dispatch_state = CASE WHEN ${free} THEN 'queued' ELSE dispatch_state END,
        dispatch_error = CASE WHEN ${free} THEN NULL ELSE dispatch_error END,
        dispatch_deferred_until = CASE WHEN ${free} THEN NULL ELSE dispatch_deferred_until END,
        wait_reason = CASE WHEN ${free} THEN NULL ELSE wait_reason END,
        wait_since = CASE WHEN ${free} THEN NULL ELSE wait_since END,
        wait_streak = CASE WHEN ${free} THEN 0 ELSE wait_streak END,
        wait_source = CASE WHEN wait_source = '${WAIT_SOURCE_PR}' THEN NULL ELSE wait_source END,
        updated_at = ?
      WHERE id = ?`,
  ).run(ts, taskId);
}
