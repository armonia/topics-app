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
 * A plain yes written on the card ("ok", "va bene") is that word and lands the card
 * in the same gesture (see `isSightOkYes`). `TOPICS_SIGHT_OK_APPROVERS` (comma separated authors) narrows who may give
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

/** A question that asks a person for the sight-ok. Once a person decided the land, it has no one left to ask. */
export function asksSightOk(ask: string | null | undefined): boolean {
  return SIGHT_OK_RE.test(ask ?? "");
}
const UI_PATH_RE = /^client\/src\//;

/**
 * The plain yes a person writes under a delivery ("ok", "k", "va bene", "approva").
 * On a card waiting for the sight-ok that word IS the ok: the comments route lands the
 * card instead of sending it back to the agent, which would move `review_at` past the
 * very comment that was meant to count (card afc2db15). Anything longer than the yes
 * itself is feedback and keeps the old reject-and-resume.
 */
const YES_WORD = "(?:ok(?:ay)?|k|va bene|approva(?:ta|to)?|approvo|s[i\u00ec]|lgtm|perfetto|ottimo|ok a vista)"; // allow-italian: the yes words a person types
const SIGHT_OK_YES_RE = new RegExp(`^${YES_WORD}(?:[\\s,.!]+${YES_WORD})*[\\s.!]*$`, "i");

export function isSightOkYes(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  return t.length > 0 && t.length <= 40 && SIGHT_OK_YES_RE.test(t);
}

/**
 * A request carrying an agent's credential (the daemon token, the old gateway token,
 * any bearer). The interface never sends one: a person's surface authenticates with
 * the device cookie or with the loopback shell. A comment such a request writes is an
 * agent's, whatever the route defaults to, so it can never be the sight-ok.
 */
export function carriesAgentCredential(headers: Headers): boolean {
  return !!(headers.get("authorization")?.trim() || headers.get("x-daemon-token")?.trim() || headers.get("x-gateway-token")?.trim());
}

/**
 * The brief ASKS for the sight-ok, as opposed to merely naming it. On 13/12 two server-only cards
 * (2e686774, f7778c9f) were held because their brief told the story of an earlier «ok a vista»
 * ("falso «ok a vista» per checkout indietro", "in attesa dell'ok a vista"). A request is a verb or
 * preposition in front of the words ("serve l'ok a vista", "senza ok a vista", "chiedi un ok a vista")
 * or the words opening a line as a heading ("Ok a vista: ..."); quoted text is a citation, never a request.
 */
const QUOTED_RE = /«[^»]*»|“[^”]*”|"[^"\n]*"/g;
const BRIEF_ASK_RE = new RegExp(
  "(?:\\b(?:serv[eo]n?o?|chied[eio]|richied[eio]|vuole|voglio|aspett[aio]|attend[ie]|con|senza|prima)\\s+(?:(?:il|l['’]|un|un['’]|il\\s+tuo|il\\s+suo)\\s*)?|^\\s*(?:[-*>]\\s*)?)ok a vista\\b", // allow-italian: the words a brief uses to ask
  "im",
);
export function briefAsksSightOk(brief: string): boolean {
  return BRIEF_ASK_RE.test(brief.replace(QUOTED_RE, " "));
}

/** True when the card is one a person must look at before it lands. */
export function needsSightOk(brief: string, files: readonly string[] | null): boolean {
  if (briefAsksSightOk(brief)) return true;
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
