import type { Database } from "bun:sqlite";
import { readWorkflowRules } from "../board-workflow";
import { resolveOwnerNames } from "../app-settings";
import { recordedActor } from "../../../shared/comment-author";
import type { TaskService } from "../tasks";
import { bounceKeyOf, isReconcilerOn, priorBounces, recordBounce, resetBounces, roundVerdict, switchCardModel } from "../bounce-rounds";

/** Sends back from review to work a card may take before the next one goes to a person. */
const MAX_REVIEW_BOUNCES = 3;

/** Start of the question line; deduplication and cleanup key on it, never on the counter. */
const ASK_MARKER = " — Questa card è già tornata in lavoro"; // allow-italian: matches the parked-wait text; allow-emdash: separator of the aspetta line
/** Service note that restarts the count: bounces are counted only after the latest one. */
const BOUNCE_RESET_NOTE = "Tetto ai rimbalzi azzerato: una persona ha deciso sulla card."; // allow-italian: thread note a person reads
const RESET_LIKE = "Tetto ai rimbalzi azzerato%";
const NOT_A_PERSON = new Set(["system", "dispatcher", "schedule"]);

/** Whether a status row was written by a person (a reserved role, an agent identity or the verifier is not one). */
const isPersonAuthor = (author: string | null | undefined): boolean => {
  const a = (author ?? "").trim();
  return recordedActor("human", a) === "human" && !NOT_A_PERSON.has(a) && a !== "verifier";
};

const isAskLine = (l: string) => l.startsWith("aspetta: ") && l.includes(ASK_MARKER);

/** Is the card waiting for a person because the cap refused a send back? Nothing may bounce or land it until one moves it. */
export const isHeldByBounceCap = (description: string | null | undefined): boolean => (description ?? "").split("\n").some(isAskLine);

/**
 * A CARD THAT BOUNCES review → in_progress TOO MANY TIMES GOES TO A PERSON. Card 468346c5 came back to review 23 times
 * in two days, each return waking the coordinator with a full turn. After MAX_REVIEW_BOUNCES sends back the next one is
 * refused: the card stays in review with the question for the owner, and a person decides.
 * The cap binds only non-human moves (Regia, agents, dispatcher): a person's move is the answer to the question, always
 * passes, drops the question line and restarts the count.
 * Only non-human moves are counted: a person's own send backs never use up the cap.
 * On a board whose reviewer covers classes the red-CI send-back (signed "system", capped by its own rounds) is exempt
 * and not counted; Regia and agents stay under the cap there too.
 * A refusal also drops the land decision (`land_intent`), and the automatic land refuses a held card.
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
  /** The sender's words, when the door has them: they tell one cause from another. */
  reason?: string | null,
): P {
  if (row.parent_task_id || current !== "review" || !patch.status || patch.status === "review") return patch;
  const description = patch.description ?? row.description ?? "";
  const isPerson = recordedActor(actor, by) === "human" && !NOT_A_PERSON.has((by ?? "").trim());
  // A person who moves the card out of review, wherever to, has answered the question.
  const single = isReconcilerOn(db, row.project_id);
  if (isPerson) {
    if (single) resetBounces(db, taskId);
    const lines = description.split("\n");
    if (!lines.some(isAskLine)) return patch;
    try {
      svc.addComment({ taskId, author: "system", kind: "service", content: BOUNCE_RESET_NOTE });
    } catch { /* best-effort */ }
    return { ...patch, description: lines.filter((l) => !isAskLine(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim() };
  }
  if (patch.status !== "in_progress") return patch;
  // Reconciler "on": one count for every sender replaces the cap below (KANBAN-RECON-06).
  if (single) return capByRounds(svc, db, taskId, patch, description, by ?? actor, reason);
  // A board whose reviewer covers classes never turns a red-CI send-back (signed "system") into a question for a person:
  // that path has its own cap of rounds and the log goes back to the agent. Regia and agents stay under this cap.
  let exemptSystem = false;
  try { exemptSystem = !!row.project_id && (readWorkflowRules(db, row.project_id).reviewerCovers ?? []).length > 0; } catch { /* rules unreadable: the cap applies */ }
  // Only moves made by a non-human signer count: a person's send back is a decision, not a bounce.
  const authors = db.prepare(
    "SELECT author FROM task_comments WHERE task_id = ? AND kind = 'status' AND content LIKE ? "
    + "AND rowid > COALESCE((SELECT MAX(rowid) FROM task_comments WHERE task_id = ? AND kind = 'service' AND content LIKE ?), 0)",
  ).all(taskId, "review→in_progress%", taskId, RESET_LIKE) as { author: string | null }[];
  const bounces = authors.filter((r) => !isPersonAuthor(r.author) && !(exemptSystem && (r.author ?? "").trim() === "system")).length;
  if (bounces < MAX_REVIEW_BOUNCES) return patch;
  if (exemptSystem && (by ?? "").trim() === "system") return patch;
  const owner = resolveOwnerNames()[0] ?? "attilio";
  const line = `aspetta: ${owner}${ASK_MARKER} ${bounces} volte dalla review: come si procede?`; // allow-italian: the question a person reads
  const lines = description.split("\n");
  const at = lines.findIndex(isAskLine);
  if (at >= 0) lines[at] = line; else lines.push(...(description ? ["", line] : [line]));
  // One note per block: a later refused attempt only updates the counter of the line.
  if (at < 0) {
    try {
      svc.addComment({ taskId, author: "system", kind: "service", content: `Rimbalzo review → lavoro bloccato dopo ${bounces} giri: la card resta in review e aspetta ${owner}.` }); // allow-italian: thread note a person reads
    } catch { /* best-effort */ }
  }
  // A card that waits for a person must not reach main on a decision taken before the refusal.
  svc.setLandIntent({ taskId, who: null });
  return { ...patch, status: undefined, stage: undefined, description: lines.join("\n") };
}

/** The single count (`bounce-rounds.ts`): send, send on another model, or stop with one question. */
function capByRounds<P extends { status?: unknown; stage?: unknown; description?: string | null }>(
  svc: TaskService, db: Database, taskId: string, patch: P, description: string, actor: string, reason: string | null | undefined,
): P {
  const key = bounceKeyOf(db, taskId, reason);
  const verdict = roundVerdict(priorBounces(db, taskId, svc.get(taskId)?.comments ?? []), key);
  const note = (content: string) => { try { svc.addComment({ taskId, author: "system", kind: "service", content }); } catch { /* best-effort */ } };
  if (verdict.kind === "send") {
    recordBounce(db, taskId, key, actor);
    if (verdict.switchModel) {
      const model = switchCardModel(db, taskId, null);
      note(`Third send-back for the same cause (${key.cause}: ${key.object || "not named"}): the next round runs on ${model}, in a new session. The three attempts are in this thread.`);
    }
    return patch;
  }
  const owner = resolveOwnerNames()[0] ?? "attilio";
  const line = `aspetta: ${owner}${ASK_MARKER} ${verdict.rounds} volte dalla review: come si procede? (${verdict.why})`; // allow-italian: the question a person reads
  const lines = description.split("\n");
  const at = lines.findIndex(isAskLine);
  if (at >= 0) lines[at] = line;
  else {
    lines.push(...(description ? ["", line] : [line]));
    note(`No more send-backs: ${verdict.why}. The card waits for ${owner}.`);
  }
  svc.setLandIntent({ taskId, who: null });
  return { ...patch, status: undefined, stage: undefined, description: lines.join("\n") };
}
