/**
 * An archived card is off the board. A write that moves or judges it used to
 * answer as on a live one and leave it archived, so the caller believed it had
 * put the card back to work.
 */
import { archivedSentence } from "../../shared/card-merge-note";
import type { TaskService } from "../services/tasks";

/** The 409 for an agent's update, wait or verdict on an archived card; null when the card is live. */
export function refuseArchived(
  got: ReturnType<TaskService["get"]> | undefined,
  json: (body: unknown, status?: number) => Response,
): Response | null {
  if (!got?.task.archived) return null;
  return json({
    error: `card ${got.task.id.slice(0, 8)} «${got.task.text}» is ${archivedSentence(got.comments)}: it is off the board and nothing was changed. Work on the card that carries it now, or ask a person to restore it.`,
    code: "task_archived",
  }, 409);
}
