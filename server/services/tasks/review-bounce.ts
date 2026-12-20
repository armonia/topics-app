import { resolveOwnerNames } from "../app-settings";
import type { TaskService } from "../tasks";

/** Sends back from review to work a card may take before the next one goes to a person. */
export const MAX_REVIEW_BOUNCES = 3;

/**
 * A CARD THAT BOUNCES review → in_progress TOO MANY TIMES GOES TO A PERSON. Card 468346c5 came back to review 23 times
 * in two days, each return waking the coordinator with a full turn. After MAX_REVIEW_BOUNCES sends back the next one is
 * refused: the card stays in review with the question for the owner, and a person decides.
 * Returns the patch to apply (unchanged when the cap does not trigger).
 */
export function capReviewBounce<P extends { status?: unknown; stage?: unknown; description?: string | null }>(
  svc: TaskService,
  db: { prepare(sql: string): { get(...a: unknown[]): unknown } },
  row: { parent_task_id?: string | null; description?: string | null },
  current: string,
  taskId: string,
  patch: P,
): P {
  if (row.parent_task_id || current !== "review" || patch.status !== "in_progress") return patch;
  const bounces = (db.prepare(
    "SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ? AND kind = 'status' AND content LIKE ?",
  ).get(taskId, `review→in_progress%`) as { n: number }).n;
  if (bounces < MAX_REVIEW_BOUNCES) return patch;
  const owner = resolveOwnerNames()[0] ?? "attilio";
  const ask = `Questa card è già tornata in lavoro ${bounces} volte dalla review: come si procede?`; // allow-italian: the question a person reads
  const line = `aspetta: ${owner} — ${ask}`; // allow-italian: the parked-wait prefix is data written into task text; allow-emdash: the separator of the aspetta line
  const description = patch.description ?? row.description ?? "";
  try {
    svc.addComment({ taskId, author: "system", kind: "service", content: `Rimbalzo review → lavoro bloccato dopo ${bounces} giri: la card resta in review e aspetta ${owner}.` }); // allow-italian: thread note a person reads
  } catch { /* best-effort */ }
  return {
    ...patch,
    status: undefined,
    stage: undefined,
    description: description.includes(line) ? description : `${description}${description ? "\n\n" : ""}${line}`,
  };
}
