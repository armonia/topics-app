/**
 * «Waits for the person»: ONE definition, computed by the SERVER over the whole
 * text and sent as the `waitOnPerson` field of the card. No client redoes it
 * over the truncated preview (the description travels cut to 240 characters, so
 * a rule rerun there missed whatever sat past the cut).
 *
 * One reason per card, the most specific first: a question to answer says more
 * than «to approve».
 *
 * - question: an open question block in the thread, not answered yet, or one
 *   the agent asked while it goes on working (`openQuestion`), in any column;
 * - human_ask: what the delivery asked the person. A question with a CLASS
 *   (`shared/ask-class.ts`) always waits for a person; one without waits too,
 *   unless the board has a scheduled reviewer, which answers what is technical;
 * - waits: a waits line in the description, for an owner named in
 *   the `ownerNames` setting (an empty list names nobody, so the line never counts);
 * - review: in review and not in the CI column (`awaitsHuman`). With a
 *   scheduled reviewer on the board it counts only when the reviewer handed the
 *   card to a person (verdict «person» on this commit), or when it went past
 *   twice the interval with no pass: the reviewer did not get to it;
 * - parked: in backlog with a stop chip, and only when the cause is a person.
 *   `waited_out` is a wait on somebody that ran out; `failed` and `blocked` are
 *   a machine or a setup cause (no worktree, a start that failed), which
 *   `topics-check` owns and which no person can answer.
 */
import { PARKED_WAITED_OUT, parseQuestionBlock, pendingQuestionComment, type PendingQuestionComment } from "./board";
import { parseAskClass, readList } from "./ask-class";
import { awaitsHuman } from "./workflow";

export type WaitReason = "question" | "human_ask" | "waits" | "review" | "parked";
export interface WaitOnPerson { reason: WaitReason; detail?: string }

export interface WaitTask {
  status: string;
  stage?: string | null;
  description?: string | null;
  human_ask?: string | null;
  /** The class the question was asked under (`shared/ask-class.ts`); absent = none declared. */
  human_ask_class?: string | null;
  dispatch_state?: string | null;
  dispatch_error?: string | null;
  /**
   * The thread's last word is an unanswered question, already derived by the
   * reader that has no thread to hand (the board card carries it; the Plan
   * reads the comments themselves and leaves this unset).
   */
  awaitingAnswer?: boolean;
  /** The first question the card's agent asked without stopping (`ask_open_question`). */
  openQuestion?: string | null;
  /** When the card entered review (ISO). */
  reviewAt?: string | null;
  /** The scheduled reviewer's last pass on the card (ISO). */
  lastPassAt?: string | null;
  /** The board's scheduled review interval in minutes; 0 or absent = no reviewer on this board. */
  reviewIntervalMinutes?: number | null;
  /** The scheduled reviewer handed this delivery to a person. */
  reviewVerdictPerson?: boolean;
}

export interface WaitOptions {
  /** The names a description's waits line may carry (setting `ownerNames`). */
  ownerNames?: readonly string[];
  /** The clock, in epoch milliseconds. */
  now?: number;
}

/** A review no pass touched for this many intervals is a person's. */
export const REVIEW_STALE_INTERVALS = 2;

/** The `ownerNames` setting as a clean list: trimmed, no empty names, no duplicates (a JSON list, a comma list or an array). */
export function parseOwnerNames(raw: unknown): string[] {
  const list = typeof raw === "string" ? readList(raw) : Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  for (const item of list) {
    const name = typeof item === "string" ? item.trim() : "";
    if (name && !out.some((n) => n.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The waits line, for these owners; `null` when no owner is named. */
function waitsLineRegex(ownerNames: readonly string[] | undefined): RegExp | null {
  const names = (ownerNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (names.length === 0) return null;
  return new RegExp(`aspetta:\\s*(?:${names.map(escapeRegex).join("|")})\\b[\\s\\u2013\\u2014:-]*(.*)`, "gi"); // allow-italian: the parked-wait prefix is data written by users into task text
}

/** The question on the waits line of a description (the person's turn): `""` for a bare line, `null` for none. */
export function waitsLine(description: string | null | undefined, ownerNames: readonly string[] | undefined): string | null {
  const re = waitsLineRegex(ownerNames);
  if (!re || !description) return null;
  for (let m = re.exec(description); m; m = re.exec(description)) {
    // Written as `code`, the sentence names the line: it asks nobody.
    const before = description.slice(description.lastIndexOf("\n", m.index) + 1, m.index);
    if (before.split("`").length % 2 === 0) { re.lastIndex = m.index + 1; continue; }
    // The line is often quoted inside a sentence: drop the closing quote and full stop.
    return (m[1] ?? "").replace(/[»"”'.\s]+$/, "").trim();
  }
  return null;
}

/** The question on the waits line, or `null` when there is none (a bare line asks nothing). */
export function waitsLineAsk(description: string | null | undefined, ownerNames: readonly string[] | undefined): string | null {
  return waitsLine(description, ownerNames) || null;
}

/** Is a review card, with a reviewer on its board, still the reviewer's? */
function reviewIsPersons(t: WaitTask, now: number): boolean {
  if (t.reviewVerdictPerson) return true;
  const every = (t.reviewIntervalMinutes ?? 0) * 60_000;
  const since = Date.parse(t.lastPassAt ?? t.reviewAt ?? "");
  // No date to count from: nobody can say the reviewer is late, the card stays with it.
  return Number.isFinite(since) && now - since > REVIEW_STALE_INTERVALS * every;
}

export function waitOnPerson(
  t: WaitTask,
  comments: readonly PendingQuestionComment[],
  opts: WaitOptions = {},
): WaitOnPerson | null {
  if (t.status === "done") return null;
  const reviewerOn = (t.reviewIntervalMinutes ?? 0) > 0;
  const q = pendingQuestionComment(comments);
  const parsed = q ? parseQuestionBlock(q.content) : null;
  if (parsed) return { reason: "question", detail: parsed.question };
  if (t.awaitingAnswer) return { reason: "question" };
  if (t.openQuestion) return { reason: "question", detail: t.openQuestion };
  const ask = t.human_ask?.trim();
  const askClass = parseAskClass(t.human_ask_class);
  // A `technical` doubt is the system's to settle: it is never quoted to a person.
  if (ask && askClass !== "technical" && (askClass || !(reviewerOn && t.status === "review"))) {
    return { reason: "human_ask", detail: ask };
  }
  const waits = waitsLine(t.description, opts.ownerNames);
  if (waits !== null) return { reason: "waits", ...(waits ? { detail: waits } : {}) };
  if (awaitsHuman(t)) {
    if (!reviewerOn || reviewIsPersons(t, opts.now ?? Date.now())) return { reason: "review" };
    return null;
  }
  if (t.status === "backlog" && t.dispatch_state === PARKED_WAITED_OUT) {
    const why = t.dispatch_error?.trim();
    return { reason: "parked", ...(why ? { detail: why } : {}) };
  }
  return null;
}
