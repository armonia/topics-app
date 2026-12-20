import type { Database } from "bun:sqlite";
import { readWorkflowRules } from "../board-workflow";
import { resolveOwnerNames } from "../app-settings";
import { recordedActor } from "../../../shared/comment-author";
import type { TaskService } from "../tasks";

/** Sends back from review to work a card may take before the next one goes to a person. */
const MAX_REVIEW_BOUNCES = 3;

/** Start of the question line; deduplication and cleanup key on it, never on the counter. */
const ASK_MARKER = " — Questa card è già tornata in lavoro"; // allow-italian: matches the parked-wait text; allow-emdash: separator of the aspetta line
/** Service note that restarts the count: bounces are counted only after the latest one. */
const BOUNCE_RESET_NOTE = "Tetto ai rimbalzi azzerato: una persona ha rimandato la card in lavoro."; // allow-italian: thread note a person reads
const RESET_LIKE = "Tetto ai rimbalzi azzerato%";
const NOT_A_PERSON = new Set(["system", "dispatcher", "schedule"]);

const isAskLine = (l: string) => l.startsWith("aspetta: ") && l.includes(ASK_MARKER);

/**
 * A CARD THAT BOUNCES review → in_progress TOO MANY TIMES GOES TO A PERSON. Card 468346c5 came back to review 23 times
 * in two days, each return waking the coordinator with a full turn. After MAX_REVIEW_BOUNCES sends back the next one is
 * refused: the card stays in review with the question for the owner, and a person decides.
 * The cap binds only non-human moves (Regia, agents, dispatcher): a person's move is the answer to the question, always
 * passes, drops the question line and restarts the count.
 * A board whose reviewer covers classes is exempt: its bounces never become a question for a person.
 * Returns the patch to apply (unchanged when the cap does not trigger).
 */
export function capReviewBounce<P extends { status?: unknown; stage?: unknown; description?: string | null }>(
  svc: TaskService,
  db: Database,
  row: { parent_task_id?: string | null; description?: string | null; project_id?: string },
  current: string,
  taskId: string,
  patch: P,
  actor: string,
  by: string | null | undefined,
): P {
  if (row.parent_task_id || current !== "review" || patch.status !== "in_progress") return patch;
  const description = patch.description ?? row.description ?? "";
  const isPerson = recordedActor(actor, by) === "human" && !NOT_A_PERSON.has((by ?? "").trim());
  if (isPerson) {
    const lines = description.split("\n");
    if (!lines.some(isAskLine)) return patch;
    try {
      svc.addComment({ taskId, author: "system", kind: "service", content: BOUNCE_RESET_NOTE });
    } catch { /* best-effort */ }
    return { ...patch, description: lines.filter((l) => !isAskLine(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim() };
  }
  const bounces = (db.prepare(
    "SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ? AND kind = 'status' AND content LIKE ? "
    + "AND rowid > COALESCE((SELECT MAX(rowid) FROM task_comments WHERE task_id = ? AND kind = 'service' AND content LIKE ?), 0)",
  ).get(taskId, "review→in_progress%", taskId, RESET_LIKE) as { n: number }).n;
  if (bounces < MAX_REVIEW_BOUNCES) return patch;
  // A board whose reviewer covers classes never turns a CI outcome into a question for a person: the log goes back to the agent.
  try { if (row.project_id && (readWorkflowRules(db, row.project_id).reviewerCovers ?? []).length > 0) return patch; } catch { /* rules unreadable: the cap applies */ }
  const owner = resolveOwnerNames()[0] ?? "attilio";
  const line = `aspetta: ${owner}${ASK_MARKER} ${bounces} volte dalla review: come si procede?`; // allow-italian: the question a person reads
  const lines = description.split("\n");
  const at = lines.findIndex(isAskLine);
  if (at >= 0) lines[at] = line; else lines.push(...(description ? ["", line] : [line]));
  try {
    svc.addComment({ taskId, author: "system", kind: "service", content: `Rimbalzo review → lavoro bloccato dopo ${bounces} giri: la card resta in review e aspetta ${owner}.` }); // allow-italian: thread note a person reads
  } catch { /* best-effort */ }
  return { ...patch, status: undefined, stage: undefined, description: lines.join("\n") };
}
