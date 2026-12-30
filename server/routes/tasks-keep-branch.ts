/**
 * The branch a wait must keep, asked before the wait is written.
 *
 * Git answers off the event loop, and on a busy machine that takes seconds: a
 * person can stop the card in the meantime, and parking it then would put it
 * back in the queue. The card is read again after git, and a changed one is refused.
 * A person who takes the card cuts the turn and leaves status and topic as they
 * were, so the hold is asked too.
 */
import type { TaskService } from "../services/tasks";

/** The branch (`null` = none to keep), or the 409 for a card a person holds, or that changed status or topic, or was archived, while git was answering. */
export async function askBranchToKeep(
  svc: Pick<TaskService, "get" | "branchToKeep" | "isHeld">,
  taskId: string,
  json: (body: unknown, status?: number) => Response,
): Promise<{ branch: string | null } | Response> {
  const before = svc.get(taskId)?.task;
  const branch = await svc.branchToKeep(taskId);
  const after = svc.get(taskId)?.task;
  const held = svc.isHeld(taskId);
  if (!held && before?.status === after?.status && before?.archived === after?.archived && (before?.assignedTopicId ?? null) === (after?.assignedTopicId ?? null)) return { branch };
  return json({
    error: `the card ${held ? "is in a person's hands" : `changed while its wait was being written (now ${after?.archived ? "archived" : after?.status ?? "gone"})`}: nothing was parked. Read it again before going on.`,
    code: "card_changed",
  }, 409);
}
