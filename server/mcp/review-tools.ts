/**
 * `review_task`: the verdict on a card in review, for a chat that reviews cards.
 *
 * It is the board's own `POST /api/boards/:projectId/tasks/:taskId/review` with
 * this session's credentials, the call a chat made by hand before. Every gate and
 * the signature are the route's: nothing is checked here INSTEAD of it, and there
 * is no `force`.
 */
import { hasCodeToLand } from "../../shared/board";
import { LAND_ACTION_LABEL, isBoardActionLabel } from "../../shared/board-parking";
import { HttpAnswerError, httpJson } from "./topics-http";
import type { ParsedArgs } from "./topics-http";

type ReviewedCard = Parameters<typeof hasCodeToLand>[0] & {
  id: string;
  text?: string;
  status?: string;
  stage?: string | null;
  projectId: string;
  priorBranch?: string | null;
  landing?: unknown;
};

/** The card by full or 8-character id: this chat's board first, then the cards in review everywhere. */
async function findCard(args: ParsedArgs, ref: string, fetchImpl: typeof fetch): Promise<ReviewedCard> {
  let found: ReviewedCard | undefined;
  try {
    const own = await httpJson<{ task?: ReviewedCard }>(args, "GET", `/api/sessions/${encodeURIComponent(args.sessionKey)}/tasks/${encodeURIComponent(ref)}`, undefined, fetchImpl);
    found = own?.task;
  } catch (err) {
    if (!(err instanceof HttpAnswerError) || err.status !== 404) throw err;
  }
  if (!found) {
    const feed = await httpJson<{ tasks?: ReviewedCard[] }>(args, "GET", "/api/all-boards/tasks?status=review", undefined, fetchImpl);
    const hits = (feed?.tasks ?? []).filter((t) => t.id === ref || (ref.length >= 8 && t.id.startsWith(ref)));
    if (hits.length > 1) {
      throw new Error(`review_task: task id prefix ${ref} is ambiguous: ${hits.map((t) => `${t.id} «${t.text}»`).join("; ")}`);
    }
    if (!hits[0]) throw new Error(`review_task: no card ${ref} on this board, and none in review on another one`);
    found = hits[0];
  }
  const full = await httpJson<{ task?: ReviewedCard }>(args, "GET", `/api/boards/${encodeURIComponent(found.projectId)}/tasks/${encodeURIComponent(found.id)}`, undefined, fetchImpl);
  if (!full?.task) throw new Error(`review_task: card ${ref} could not be read`);
  return full.task;
}

export async function callReviewTask(
  args: ParsedArgs,
  toolArgs: { task_id?: unknown; decision?: unknown; reason?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const ref = typeof toolArgs?.task_id === "string" ? toolArgs.task_id.trim() : "";
  if (!ref) throw new Error("review_task: 'task_id' (string) is required");
  const decision = toolArgs.decision;
  if (decision !== "merge" && decision !== "send_back") throw new Error("review_task: 'decision' must be 'merge' or 'send_back'");
  const reason = typeof toolArgs.reason === "string" ? toolArgs.reason.trim() : "";
  if (decision === "send_back" && !reason) throw new Error("review_task: 'reason' is required to send a card back");
  // The board EXECUTES these words as a button: a reason equal to one would merge a card being sent back.
  if (isBoardActionLabel(reason)) throw new Error(`review_task: '${reason}' is a board button, not a reason. Say why in your own words`);

  const card = await findCard(args, ref, fetchImpl);
  const title = `«${(card.text ?? "").replace(/\s+/g, " ").trim()}»`;
  if (card.status !== "review") throw new Error(`review_task: ${title} is in ${card.status}, not in review`);

  // With code to merge, "merge" is the board's land button; otherwise it is the plain approve.
  const hasCode = hasCodeToLand(card) || (!card.deliveryBranch && !!card.priorBranch);
  const body = decision === "send_back"
    ? { decision: "reject", comment: reason }
    : { decision: "approve", ...(hasCode ? { comment: LAND_ACTION_LABEL } : {}), ...(reason ? { note: reason } : {}) };
  const after = await httpJson<ReviewedCard>(args, "POST", `/api/boards/${encodeURIComponent(card.projectId)}/tasks/${encodeURIComponent(card.id)}/review`, body, fetchImpl);

  const head = `reviewed ${card.id.slice(0, 8)} ${title}`;
  if (decision === "send_back") return `${head}: sent back → ${after?.status ?? "in_progress"}`;
  if (after?.status === "done") return `${head}: approved → done`;
  if (after?.landing) return `${head}: approved, merge queued. The card stays in review until main confirms it: check with get_task`;
  if (after?.stage === "ci") return `${head}: approved, waiting for CI before the merge: check with get_task`;
  return `${head}: approved, but the card is still in ${after?.status ?? "review"}: read its thread with get_task`;
}
