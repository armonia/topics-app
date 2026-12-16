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
import { agentAuthor, canonicalAgentAuthor, UNIDENTIFIED_AGENT_ID, UNKNOWN_AGENT_ID } from "../../shared/comment-author";

export { sightDelegationFor } from "./sight-ok-delegation";

export interface VisualOkComment {
  id?: string | null;
  content?: string | null;
  media?: readonly string[] | null;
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
  return !!(headers.get("authorization")?.trim() || headers.get("x-daemon-token")?.trim() || headers.get("x-gateway-token")?.trim() || headers.get("x-agent-token")?.trim());
}

/**
 * The brief asks for the sight-ok unless every mention of it is quoted. Quoted text is a citation of an
 * earlier gate (2e686774, f7778c9f on 13/12); any bare mention still holds the card, because a word list
 * of "request" verbs missed a real ask (3d2ede1d, a logo card) and a missed
 * ask lands UI unseen, while a needless hold costs one plain "ok" from a person, which lands the card.
 */
const QUOTED_RE = /«[^»\n]*»|“[^”\n]*”|"[^"\n]*"/g;
export function briefAsksSightOk(brief: string): boolean {
  return SIGHT_OK_RE.test(brief.replace(QUOTED_RE, " "));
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

/** The brief (or a reviewer) asks for a person's own eye: a product choice no agent may settle. */
const HUMAN_EYE_RE = /scelta di prodotto|decisione di prodotto|product (?:choice|decision)|occhio umano|human eye|(?:tuo|suo) occhio/i; // allow-italian: the words a brief or a reviewer writes
const VERDICT_MERGE_RE = /\bverdetto\s*[:-]?\s*\**\s*unire\b|\bverdict\s*[:-]?\s*\**\s*merge\b/i; // allow-italian: the verdict word of the reviewer

export interface DelegatedSightOk {
  /** The reviewer's comment that carried the verdict. */
  verdictId: string | null;
  reviewer: string;
  proofs: string[];
}

/**
 * The sight-ok given by an independent reviewer, when the board allows it.
 * It needs, together: a verdict "unire" written by an agent signature that is a real session and NOT one of the
 * delivery's authors, visual proof on the thread (or the card preview), no request for a person's eye in the
 * brief, and no reviewer saying a human eye is needed. CI stays the business of the land's other gates.
 */
export function delegatedSightOk(args: {
  brief: string;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
  deliveryAuthors: ReadonlyArray<string | null | undefined>;
  previewImage?: string | null;
}): DelegatedSightOk | null {
  if (HUMAN_EYE_RE.test(args.brief.replace(QUOTED_RE, " "))) return null;
  const mine = new Set(args.deliveryAuthors.map((a) => canonicalAgentAuthor(a)).filter((a): a is string => !!a));
  const after = args.thread.filter((c) => !args.reviewAt || (!!c.createdAt && c.createdAt >= args.reviewAt));
  const reviewerOf = (c: VisualOkComment): string | null => {
    const who = canonicalAgentAuthor(c.author);
    if (!who || who === agentAuthor(UNKNOWN_AGENT_ID) || who === agentAuthor(UNIDENTIFIED_AGENT_ID)) return null;
    return who;
  };
  const agentWords = after.filter((c) => reviewerOf(c) && c.kind !== "status" && c.kind !== "service");
  if (agentWords.some((c) => !mine.has(reviewerOf(c)!) && HUMAN_EYE_RE.test(c.content ?? ""))) return null;
  const verdict = agentWords.find((c) => !mine.has(reviewerOf(c)!) && VERDICT_MERGE_RE.test(c.content ?? ""));
  if (!verdict) return null;
  const proofs = after.flatMap((c) => c.media ?? []);
  if (args.previewImage) proofs.push(args.previewImage);
  if (proofs.length === 0) return null;
  return { verdictId: verdict.id ?? null, reviewer: reviewerOf(verdict)!, proofs: [...new Set(proofs)] };
}

/** The reason to hold the land, or `null` when it may go ahead. */
export function visualOkHold(args: {
  brief: string;
  files: readonly string[] | null;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
  delegate?: (() => DelegatedSightOk | null) | null;
}): string | null {
  if (!needsSightOk(args.brief, args.files)) return null;
  if (hasSightOk(args.reviewAt, args.thread)) return null;
  if (args.delegate?.()) return null;
  return "this card touches the interface or asks for a sight-ok: it stays in review until a person writes their ok on it";
}

interface HoldTask { status: string; text: string; assignedTopicId?: string | null; previewImage?: string | null; description?: string | null; deliveryCommit?: string | null; reviewAt?: string | null; landIntent?: string | null }

/**
 * The hold for a card in review, reading the delivered files itself. Every path that lands a card
 * (approve, the land button, the board action, the auto-lander) asks this one question.
 * Files that cannot be read count as UI until verified: the brief alone is not enough.
 */
export async function sightOkHoldOf(
  got: { task: HoldTask; comments?: ReadonlyArray<VisualOkComment> } | undefined | null,
  taskId: string,
  deliveryFiles?: (taskId: string, commit: string) => Promise<readonly string[] | null>,
  /** The board's delegation: `enabled` is the person's switch; `trace` writes the audit note on the card. */
  delegation?: { enabled: boolean; trace?: (d: DelegatedSightOk) => void },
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
    delegate: delegation?.enabled ? () => {
      const found = delegatedSightOk({
        brief: `${got.task.text}\n${got.task.description ?? ""}`,
        reviewAt: got.task.reviewAt ?? null,
        thread: got.comments ?? [],
        deliveryAuthors: [agentAuthor(got.task.assignedTopicId), ...(got.comments ?? []).filter((c) => c.kind === "delivery").map((c) => c.author)],
        previewImage: got.task.previewImage ?? null,
      });
      if (found) try { delegation.trace?.(found); } catch { /* the trace never blocks the land */ }
      return found;
    } : null,
  });
}
