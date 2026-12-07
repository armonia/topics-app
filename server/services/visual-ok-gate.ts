/**
 * A UI card does not land without a person's sight-ok.
 *
 * 2026-12-06: a conductor approved and merged a UI card with a green CI, no
 * photo and no person's ok, although the brief said "do not merge without the
 * sight-ok". The rule lived in prose and did not hold; this is the check.
 *
 * A card needs the ok when it touches `client/src` or its brief asks for one
 * ("ok a vista"). The ok is any person's word in the thread after the card
 * entered review. Nothing in the request itself counts as the ok: the interface
 * mark is a header any API client can send, so only the thread is trusted.
 * `TOPICS_SIGHT_OK_APPROVERS` (comma separated authors) narrows who may give
 * it; empty means any person.
 */
import { isPersonSpeech } from "../../shared/board";

export interface VisualOkComment {
  author?: string | null;
  kind?: string | null;
  createdAt?: string | null;
  quiet?: boolean | null;
}

const SIGHT_OK_RE = /\bok a vista\b/i;
const UI_PATH_RE = /^client\/src\//;

/** True when the card is one a person must look at before it lands. */
export function needsSightOk(brief: string, files: readonly string[] | null): boolean {
  if (SIGHT_OK_RE.test(brief)) return true;
  return (files ?? []).some((f) => UI_PATH_RE.test(f));
}

function approversFromEnv(): string[] {
  return (process.env.TOPICS_SIGHT_OK_APPROVERS ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
}

/** True when a person spoke on the card after the delivery entered review. */
export function hasSightOk(reviewAt: string | null | undefined, thread: ReadonlyArray<VisualOkComment>, approvers: readonly string[] = approversFromEnv()): boolean {
  const listed = (c: VisualOkComment) => approvers.length === 0 || approvers.includes((c.author ?? "").trim().toLowerCase());
  return thread.some((c) => isPersonSpeech(c) && listed(c) && (!reviewAt || (!!c.createdAt && c.createdAt >= reviewAt)));
}

/** The reason to hold the land, or `null` when it may go ahead. */
export function visualOkHold(args: {
  brief: string;
  files: readonly string[] | null;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
}): string | null {
  if (!needsSightOk(args.brief, args.files)) return null;
  if (hasSightOk(args.reviewAt, args.thread)) return null;
  return "this card touches the interface or asks for a sight-ok: it stays in review until a person writes their ok on it";
}

interface HoldTask { status: string; text: string; description?: string | null; deliveryCommit?: string | null; reviewAt?: string | null; landIntent?: string | null }

/**
 * The hold for a card in review, reading the delivered files itself. Every path that lands a card
 * (approve, the land button, the board action, the auto-lander) asks this one question.
 * Files that cannot be read count as UI until verified: the brief alone is not enough.
 */
export async function sightOkHoldOf(
  got: { task: HoldTask; comments?: ReadonlyArray<VisualOkComment> } | undefined | null,
  taskId: string,
  deliveryFiles?: (taskId: string, commit: string) => Promise<readonly string[] | null>,
): Promise<string | null> {
  if (!got || got.task.status !== "review") return null;
  // A person's decision already passed this gate (a green re-delivery after a red keeps it): not asked twice.
  if (got.task.landIntent === "human") return null;
  let files: readonly string[] | null = null;
  try { files = got.task.deliveryCommit && deliveryFiles ? await deliveryFiles(taskId, got.task.deliveryCommit) : null; } catch { files = got.task.deliveryCommit ? ["client/src/(unverified)"] : null; }
  return visualOkHold({
    brief: `${got.task.text}\n${got.task.description ?? ""}`,
    files,
    reviewAt: got.task.reviewAt ?? null,
    thread: got.comments ?? [],
  });
}
