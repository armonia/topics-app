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
 *
 * A board may delegate the ok to an independent reviewer (`delegatedSightOk`, off by default, only a
 * person switches it): see `delegatedSightOkOf` for what that reviewer must bring.
 */
import { isPersonSpeech } from "../../shared/board";
import { AGENT_AUTHOR_PREFIX, UNIDENTIFIED_AGENT_ID, UNKNOWN_AGENT_ID, agentAuthor, canonicalAgentAuthor } from "../../shared/comment-author";
import { asksOnlyApproval } from "../../shared/workflow";

export interface VisualOkComment {
  author?: string | null;
  kind?: string | null;
  createdAt?: string | null;
  quiet?: boolean | null;
  content?: string | null;
  media?: readonly string[] | null;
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

/** The card fields the delegated ok reads. */
export interface DelegationCard {
  assignedTopicId?: string | null;
  deliveryCommit?: string | null;
  checksState?: string | null;
  checksCommit?: string | null;
  previewImage?: string | null;
  previewRetiredAt?: string | null;
  humanAsk?: string | null;
}

/** What a delegated close leaves on the card: who reviewed, what they said, what proved it. */
export interface DelegatedSightOk {
  reviewer: string;
  verdict: string;
  commit: string | null;
  proofs: string[];
  at: string | null;
}

/**
 * A reviewer's verdict line, the shape the automatic review already writes on the card
 * ("Revisione automatica: da unire. Prova: ..."). Only the start of the comment counts: a verdict
 * quoted inside a longer text is not one. "serve Attilio" (the review telling a held land) is neither.
 */
const VERDICT_HEAD = String.raw`^\s*(?:revisione(?:\s+automatica)?|verdetto|verdict|review)\s*:\s*(?:da\s+)?`; // allow-italian: the reviewer's own words
const MERGE_VERDICT_RE = new RegExp(`${VERDICT_HEAD}(?:unire|unisci|approve|approvata)\\b`, "i");
const REJECT_VERDICT_RE = new RegExp(`${VERDICT_HEAD}(?:rifare|non\\s+unire|reject|respinta)\\b`, "i");
/** The reviewer handing the card back to a person, anywhere in its words. */
const HUMAN_EYE_RE = /\bserve\s+(?:l'|un\s+|lo\s+)?occhio\s+umano\b|\bneeds\s+(?:a\s+)?human\s+eye/i; // allow-italian: the reviewer's own words
/** A brief that asks the person's eye on a product choice keeps the card for the person, delegation or not. */
const PRODUCT_CHOICE_RE = /\bscelt[ae]\s+di\s+prodotto\b|\bocchio\s+umano\b|\bproduct\s+(?:choice|decision)\b/i; // allow-italian: words a brief is written in
const VISUAL_PROOF_RE = /\.(?:png|jpe?g|webp|gif|webm|mp4|mov)$/i;

/** The brief asks a person's eye on a product choice (quoted mentions are citations, as for the sight-ok). */
export function briefAsksProductChoice(brief: string): boolean {
  return PRODUCT_CHOICE_RE.test(brief.replace(QUOTED_RE, " "));
}

/** The agent id of an identified agent author, or `null` (a person, a role, a shared credential, an unmarked caller). */
function identifiedAgent(author: string | null | undefined): string | null {
  const canon = canonicalAgentAuthor(author);
  if (!canon || !canon.startsWith(AGENT_AUTHOR_PREFIX)) return null;
  const id = canon.slice(AGENT_AUTHOR_PREFIX.length);
  return id && id !== UNIDENTIFIED_AGENT_ID && id !== UNKNOWN_AGENT_ID ? canon : null;
}

/**
 * Who wrote the delivery: the session the card is assigned to, whoever signed a delivery statement,
 * and whoever moved the card into review. A reviewer among them reviewed their own work.
 */
export function deliveryAuthors(card: DelegationCard, thread: ReadonlyArray<VisualOkComment>): Set<string> {
  const out = new Set<string>();
  if (card.assignedTopicId) out.add(agentAuthor(card.assignedTopicId));
  for (const c of thread) {
    const intoReview = c.kind === "status" && /\u2192\s*review\s*$/.test(c.content ?? "");
    if (c.kind !== "delivery" && !intoReview) continue;
    const who = canonicalAgentAuthor(c.author) ?? (c.author ?? "").trim();
    if (who) out.add(who);
  }
  return out;
}

const sameSha = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && (a.startsWith(b) || b.startsWith(a));

/**
 * The independent reviewer's ok in place of a person's, or the reason it does not stand. All of it must hold:
 *   - the brief does not ask a person's eye on a product choice, and no open question beyond the approval;
 *   - the CI is green on the delivered commit;
 *   - the last verdict after the delivery entered review is "unire", by an IDENTIFIED agent (its session
 *     token) that did not write the delivery; a shared credential proves "an agent", not which one;
 *   - nobody wrote "serve occhio umano" after the delivery;
 *   - visual proof is attached (the card's preview, or an image or video in the thread after the delivery).
 */
export function delegatedSightOkOf(args: {
  brief: string;
  card: DelegationCard;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
}): { ok: DelegatedSightOk } | { hold: string } {
  const { card, reviewAt } = args;
  if (briefAsksProductChoice(args.brief)) return { hold: "the brief asks a person's eye on a product choice" };
  const ask = (card.humanAsk ?? "").trim();
  if (ask && !asksOnlyApproval(ask) && !asksSightOk(ask)) return { hold: "the card carries an open question for a person" };
  if (card.checksState !== "pass" || !sameSha(card.checksCommit, card.deliveryCommit)) return { hold: "the CI is not green on the delivered commit" };
  const after = args.thread.filter((c) => !reviewAt || (!!c.createdAt && c.createdAt >= reviewAt));
  if (after.some((c) => !isPersonSpeech(c) && HUMAN_EYE_RE.test(c.content ?? ""))) return { hold: "the reviewer asked for a human eye" };
  const verdicts = after.filter((c) => MERGE_VERDICT_RE.test(c.content ?? "") || REJECT_VERDICT_RE.test(c.content ?? ""));
  const last = verdicts[verdicts.length - 1];
  if (!last || !MERGE_VERDICT_RE.test(last.content ?? "")) return { hold: "no reviewer verdict to merge after the delivery" };
  const reviewer = identifiedAgent(last.author);
  if (!reviewer) return { hold: "the reviewer is not identified (a shared credential): it must sign with its own session" };
  if (deliveryAuthors(card, args.thread).has(reviewer)) return { hold: "the reviewer is the author of the delivery" };
  const proofs = [
    ...(card.previewImage && !card.previewRetiredAt ? [card.previewImage] : []),
    ...after.flatMap((c) => (c.media ?? []).filter((m) => VISUAL_PROOF_RE.test(m))),
  ];
  if (proofs.length === 0) return { hold: "no visual proof attached" };
  const verdict = (last.content ?? "").trim().split("\n")[0]!.slice(0, 200);
  return { ok: { reviewer, verdict, commit: card.deliveryCommit ?? null, proofs: [...new Set(proofs)].slice(0, 8), at: last.createdAt ?? null } };
}

/** The reason to hold the land, or `null` when it may go ahead. */
export function visualOkHold(args: {
  brief: string;
  files: readonly string[] | null;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
}): string | null {
  return visualOkDecision(args).hold;
}

const PERSON_HOLD = "this card touches the interface or asks for a sight-ok: it stays in review until a person writes their ok on it";

/** The gate with the delegation: `delegated` is set when the reviewer's ok stood in for a person's. */
export function visualOkDecision(args: {
  brief: string;
  files: readonly string[] | null;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
  /** The board delegates the ok, and the card's fields the delegation reads. Absent = off. */
  delegation?: { card: DelegationCard } | null;
}): { hold: string | null; delegated?: DelegatedSightOk } {
  if (!needsSightOk(args.brief, args.files)) return { hold: null };
  if (hasSightOk(args.reviewAt, args.thread)) return { hold: null };
  if (!args.delegation) return { hold: PERSON_HOLD };
  const d = delegatedSightOkOf({ brief: args.brief, card: args.delegation.card, reviewAt: args.reviewAt, thread: args.thread });
  if ("ok" in d) return { hold: null, delegated: d.ok };
  return { hold: `${PERSON_HOLD} (the independent reviewer's ok does not stand: ${d.hold})` };
}

interface HoldTask extends DelegationCard { status: string; text: string; projectId?: string | null; description?: string | null; reviewAt?: string | null; landIntent?: string | null }

/** The board's switch and the writer of the delegated close's trace (`sight-ok-delegation.ts`). */
export interface SightOkDelegation {
  enabled(projectId: string): boolean;
  record(taskId: string, projectId: string, ok: DelegatedSightOk): void;
}

/**
 * The hold for a card in review, reading the delivered files itself. Every path that lands a card
 * (approve, the land button, the board action, the auto-lander) asks this one question.
 * Files that cannot be read count as UI until verified: the brief alone is not enough.
 * With `delegation` on for the card's board, an independent reviewer's ok may stand in for a
 * person's, and every such close is recorded on the card.
 */
export async function sightOkHoldOf(
  got: { task: HoldTask; comments?: ReadonlyArray<VisualOkComment> } | undefined | null,
  taskId: string,
  deliveryFiles?: (taskId: string, commit: string) => Promise<readonly string[] | null>,
  delegation?: SightOkDelegation | null,
): Promise<string | null> {
  if (!got || got.task.status !== "review") return null;
  // A person's decision already passed this gate (a green re-delivery after a red keeps it): not asked twice.
  if (got.task.landIntent === "human") return null;
  let files: readonly string[] | null = null;
  try { files = got.task.deliveryCommit && deliveryFiles ? await deliveryFiles(taskId, got.task.deliveryCommit) : null; } catch { files = got.task.deliveryCommit ? ["client/src/(unverified)"] : null; }
  const projectId = got.task.projectId ?? "";
  let delegated = false;
  try { delegated = !!delegation && !!projectId && delegation.enabled(projectId); } catch { delegated = false; }
  const decision = visualOkDecision({
    brief: `${got.task.text}\n${got.task.description ?? ""}`,
    files,
    reviewAt: got.task.reviewAt ?? null,
    thread: got.comments ?? [],
    delegation: delegated ? { card: got.task } : null,
  });
  if (decision.delegated) {
    // No trace, no close: a delegated ok nobody can reread is the unseen land this gate exists against.
    try { delegation!.record(taskId, projectId, decision.delegated); }
    catch { return "the independent reviewer's ok could not be recorded on the card: it stays in review"; }
  }
  return decision.hold;
}
