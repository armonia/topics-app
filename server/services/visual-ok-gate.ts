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

export { sightDelegationFor, sightDelegatedNow } from "./sight-ok-delegation";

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
/** A verdict is a line that STARTS with the word ("Verdetto: unire"); a sentence that merely mentions it is not one. */
const VERDICT_LINE_RE = /^[\s>*_#-]*(?:verdetto|verdict)\s*[:-]?\s*[*_]*\s*([\p{L}]+)/gimu; // allow-italian: the verdict word of the reviewer
const MERGE_WORDS = new Set(["unire", "merge"]); // allow-italian: the verdict word of the reviewer

/** The last verdict word a comment carries (its last verdict line), lowercased, or null. */
function verdictWordOf(content: string | null | undefined): string | null {
  let last: string | null = null;
  for (const m of (content ?? "").matchAll(VERDICT_LINE_RE)) last = m[1]!.toLowerCase();
  return last;
}

/** Only an image or a video shows a screen: a log or a document is not a visual proof. */
const VISUAL_PROOF_RE = /\.(png|jpe?g|webp|gif|webm|mp4|mov)(?:[?#].*)?$/i;

/**
 * Non-visual evidence a verdict can carry instead of a picture (card 7354187b, 18/12): a behaviour with no
 * surface to photograph (a Tauri window, which does not exist on the nodes) can still be proven by tests,
 * mutations that turn them red, or `file:line` references. Images stay welcome, never required.
 */
const EVIDENCE_RES: ReadonlyArray<RegExp> = [
  /(?<![\w/.-])(?:[\w.-]+\/)*[\w.-]+\.[a-z]{1,5}:\d+(?::\d+)?\b/gi, // file:line
  /\b(?:bun|npm|pnpm|yarn|npx|bunx|cargo|go|deno)\s+(?:run\s+)?test\b|\b(?:pytest|vitest|jest)\b/gi, // a test command
  /\bmutazion[ei]\b|\bmutations?\b|\bmutant[ie]?\b/gi, // allow-italian: the words for mutation testing
];

/** The non-visual evidence a verdict comment names (at most a few, deduplicated), in order of appearance. */
export function nonVisualEvidenceOf(content: string | null | undefined): string[] {
  const text = content ?? "";
  const found: Array<{ at: number; what: string }> = [];
  for (const re of EVIDENCE_RES) for (const m of text.matchAll(re)) found.push({ at: m.index ?? 0, what: m[0] });
  return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.what))].slice(0, 5);
}

export interface DelegatedSightOk {
  /** The reviewer's comment that carried the verdict. */
  verdictId: string | null;
  reviewer: string;
  proofs: string[];
}

/** The merge verdicts standing on this review round (one per independent reviewer), or null when any of them
 * says otherwise, none spoke, or somebody asks for a person's eye. */
function standingMergeVerdicts(args: {
  brief: string;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
  deliveryAuthors: ReadonlyArray<string | null | undefined>;
}): { standing: { c: VisualOkComment; word: string }[]; after: VisualOkComment[]; reviewerOf: (c: VisualOkComment) => string | null } | null {
  if (HUMAN_EYE_RE.test(args.brief.replace(QUOTED_RE, " "))) return null;
  const mine = new Set(args.deliveryAuthors.map((a) => canonicalAgentAuthor(a)).filter((a): a is string => !!a));
  const after = args.thread.filter((c) => !args.reviewAt || (!!c.createdAt && c.createdAt >= args.reviewAt));
  const reviewerOf = (c: VisualOkComment): string | null => {
    const who = canonicalAgentAuthor(c.author);
    if (!who) return null;
    const low = who.toLowerCase();
    if (low === agentAuthor(UNKNOWN_AGENT_ID).toLowerCase() || low === agentAuthor(UNIDENTIFIED_AGENT_ID).toLowerCase()) return null;
    return who;
  };
  const agentWords = after.filter((c) => reviewerOf(c) && c.kind !== "status" && c.kind !== "service");
  if (agentWords.some((c) => !mine.has(reviewerOf(c)!) && HUMAN_EYE_RE.test(c.content ?? ""))) return null;
  // Only the LAST verdict of each independent reviewer counts: a later "rimandare" withdraws an earlier "unire".
  const lastOf = new Map<string, { c: VisualOkComment; word: string }>();
  for (const c of agentWords) {
    const who = reviewerOf(c)!;
    const word = mine.has(who) ? null : verdictWordOf(c.content);
    if (word) lastOf.set(who, { c, word });
  }
  const standing = [...lastOf.values()];
  if (standing.length === 0 || standing.some((v) => !MERGE_WORDS.has(v.word))) return null;
  return { standing, after, reviewerOf };
}

/**
 * The sight-ok given by an independent reviewer, when the board allows it.
 * It needs, together: a verdict "unire" written by an agent signature that is a real session and NOT one of the
 * delivery's authors, a proof (an image or video on the thread or the card preview, OR non-visual evidence named
 * in the verdict: tests, mutations, `file:line`), no request for a person's eye in the brief, and no reviewer
 * saying a human eye is needed. CI stays the business of the land's other gates.
 */
export function delegatedSightOk(args: {
  brief: string;
  reviewAt?: string | null;
  thread: ReadonlyArray<VisualOkComment>;
  deliveryAuthors: ReadonlyArray<string | null | undefined>;
  previewImage?: string | null;
}): DelegatedSightOk | null {
  const found = standingMergeVerdicts(args);
  if (!found) return null;
  const { standing, after, reviewerOf } = found;
  const verdict = standing[standing.length - 1]!.c;
  const visual = [...after.flatMap((c) => c.media ?? []), ...(args.previewImage ? [args.previewImage] : [])].filter((m) => VISUAL_PROOF_RE.test(m));
  const evidence = standing.flatMap((v) => nonVisualEvidenceOf(v.c.content));
  const proofs = [...new Set([...visual, ...evidence])];
  if (proofs.length === 0) return null;
  return { verdictId: verdict.id ?? null, reviewer: reviewerOf(verdict)!, proofs };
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

interface HoldTask { status: string; text: string; assignedTopicId?: string | null; previewImage?: string | null; description?: string | null; deliveryCommit?: string | null; checksState?: string | null; checksCommit?: string | null; reviewAt?: string | null; landIntent?: string | null }

/**
 * The delegated sight-ok of a card in review, read from the card alone (the board's switch is the caller's).
 * The checks must NOT be red on the delivered commit; checks not yet measured on it are fine, because the
 * land's CI phase measures the delivered commit before the merge (card 7354187b, 18/12). A red result whose
 * commit is unknown counts as red on the delivered one (fail closed); a red measured on an older commit only
 * says the delivered one is not measured yet. A delivered commit is still required. `force` is not read here.
 */
export function delegatedSightOfCard(got: { task: HoldTask; comments?: ReadonlyArray<VisualOkComment> }): DelegatedSightOk | null {
  const delivered = (got.task.deliveryCommit ?? "").trim().toLowerCase();
  if (delivered.length < 7) return null;
  if (got.task.checksState === "fail") {
    const measured = (got.task.checksCommit ?? "").trim().toLowerCase();
    const onDelivered = measured.length < 7 || delivered.startsWith(measured) || measured.startsWith(delivered);
    if (onDelivered) return null;
  }
  return delegatedSightOk({
    brief: `${got.task.text}\n${got.task.description ?? ""}`,
    reviewAt: got.task.reviewAt ?? null,
    thread: got.comments ?? [],
    deliveryAuthors: deliveryAuthorsOf(got.task, got.comments ?? []),
    previewImage: got.task.previewImage ?? null,
  });
}

const deliveryAuthorsOf = (task: HoldTask, comments: ReadonlyArray<VisualOkComment>) =>
  [agentAuthor(task.assignedTopicId), ...comments.filter((c) => c.kind === "delivery").map((c) => c.author)];

/** True when independent reviewers said "unire" on the delivery now in review, and none said otherwise. */
export function mergeVerdictStands(got: { task: HoldTask; comments?: ReadonlyArray<VisualOkComment> }): boolean {
  const { task } = got;
  if (!task.deliveryCommit || !task.reviewAt) return false;
  // A commit delivered after a verdict, in the same review round, was not judged by it.
  const all = got.comments ?? [];
  const thread = all.slice(all.findLastIndex((c) => (c.content ?? "").startsWith(NEW_COMMIT_HEAD)) + 1);
  return !!standingMergeVerdicts({ brief: `${task.text}\n${task.description ?? ""}`, reviewAt: task.reviewAt, thread, deliveryAuthors: deliveryAuthorsOf(task, thread) });
}

/** How the note of a land that found nothing to merge opens. */
export const NOTHING_TO_LAND_HEAD = "Niente da atterrare:"; // allow-italian: the text a person reads on the card

/** How the line `recordDelivery` writes opens, when a commit replaces one already judged. */
export const NEW_COMMIT_HEAD = "Nuovo commit consegnato:"; // allow-italian: the text a person reads on the card

/** The judged commit, as the note of an empty land names it. */
export const judgedCommitTag = (commit: string | null | undefined): string =>
  commit ? ` (commit \`${commit.slice(0, 10)}\`)` : "";

/** The delivery now in review was judged "unire" and its land found nothing to merge: no other review is owed on it. */
export function judgedWithNothingToLand(got: { task: HoldTask; comments?: ReadonlyArray<VisualOkComment> }): boolean {
  const since = got.task.reviewAt ?? "";
  const tag = judgedCommitTag(got.task.deliveryCommit);
  if (!tag) return false;
  const found = (got.comments ?? []).some((c) =>
    (c.content ?? "").startsWith(NOTHING_TO_LAND_HEAD) && (c.content ?? "").includes(tag) && (c.createdAt ?? "") >= since);
  return found && mergeVerdictStands(got);
}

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
      const found = delegatedSightOfCard(got);
      if (found) try { delegation.trace?.(found); } catch { /* the trace never blocks the land */ }
      return found;
    } : null,
  });
}
