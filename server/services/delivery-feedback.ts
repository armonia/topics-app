/**
 * Feedback gate before review.
 *
 * The human comments on a card (and on its last two delivered versions) are a
 * checklist the delivering agent must answer one by one. Each comment gets a
 * short tag (`f:` + the first 6 chars of its id); the delivery summary has to
 * carry one line per tag, `[f:abc123] yes|no: proof` (commit, file:line, shot).
 * A tag left without a line refuses the delivery with the missing list.
 *
 * It never judges whether a feedback was respected WELL: that stays with the
 * person. Pure over a Database handle, no clock, no I/O beyond the read.
 */
import type { Database } from "bun:sqlite";
import { GUEST_AUTHOR_PREFIX } from "../../shared/comment-author";

/** How many delivered versions back the checklist reaches. */
export const FEEDBACK_VERSIONS = 2;
/** Comments shorter than this are button answers or thanks, not feedback. */
const MIN_FEEDBACK_CHARS = 8;
const TAG_LENGTH = 6;

export interface FeedbackItem {
  tag: string;
  commentId: string;
  text: string;
}

/**
 * A line a machine writes under the person's name: the channels bridge noting
 * the Discord thread it opened. Rows signed `user` are already in old threads,
 * so the signature alone cannot tell. Only the bare line: any word around it is
 * somebody speaking.
 */
const MACHINE_LINE = /^Thread Discord «[^\n]*»:\s*https:\/\/discord(?:app)?\.com\/channels\/\S+$/;

/**
 * A dated triage note (`Smistamento 10/12: …`) posted through the API under the
 * person's name. Unlike the Discord line, the API alone proves nothing and the
 * words alone neither: the person writes through it too, and may open a comment
 * that way from the app. Only both together say it is a machine.
 */
const TRIAGE_NOTE = /^Smistamento \d{1,2}\/\d{1,2}:/;

const tagOf = (id: string) => `f:${id.replace(/[^a-zA-Z0-9]/g, "").slice(0, TAG_LENGTH)}`;

export interface ThreadComment {
  id: string;
  author: string;
  content: string;
  kind?: string;
  origin?: string | null;
  createdAt: string;
}

/** Human feedback of the last delivered versions of a card, oldest first. Pure over the thread. */
export function pickFeedback(thread: ThreadComment[]): FeedbackItem[] {
  const sorted = [...thread].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  const deliveries = sorted.filter((c) => c.kind === "delivery");
  // Everything after the delivery that is FEEDBACK_VERSIONS back: the comments
  // on the last two versions plus those written since the last one.
  const since = deliveries[deliveries.length - 1 - FEEDBACK_VERSIONS]?.createdAt ?? "";
  return sorted
    .filter((c) => (c.kind ?? "comment") === "comment" && c.createdAt > since)
    .filter((c) => {
      const who = c.author.trim().toLowerCase();
      return who === "user" || who.startsWith(GUEST_AUTHOR_PREFIX);
    })
    .filter((c) => !(c.origin === "api" && TRIAGE_NOTE.test(c.content.trim())))
    .map((c) => ({ tag: tagOf(c.id), commentId: c.id, text: c.content.replace(/```zone[\s\S]*?```/g, "").trim() }))
    .filter((f) => f.text.length >= MIN_FEEDBACK_CHARS && !MACHINE_LINE.test(f.text));
}

/** Same, read from the database. */
export function collectFeedback(db: Database, taskId: string): FeedbackItem[] {
  // `*` on purpose: the dispatcher reads this on hand-made schemas too, and
  // naming `origin` throws where that column is not there.
  const rows = db
    .prepare("SELECT *, created_at AS createdAt FROM task_comments WHERE task_id = ?")
    .all(taskId) as ThreadComment[];
  return pickFeedback(rows);
}

/** Does the summary carry a ticked line for this tag: `[f:abc123] yes|no (or the Italian si) ...`? */
function isAnswered(summary: string, tag: string): boolean {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\[${escaped}\\]\\s*(s[iì]|no|yes)(?![\\p{L}])`, "iu").test(summary);
}

/** The feedback items the summary leaves without an answer. */
export function unansweredFeedback(items: FeedbackItem[], summary: string): FeedbackItem[] {
  return items.filter((f) => !isAnswered(summary, f.tag));
}

/** The checklist as the agent reads it (kickoff) or as the refusal lists it. */
export function formatFeedbackList(items: FeedbackItem[]): string {
  return items.map((f) => `- [${f.tag}] ${f.text.replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
}

/** The instruction that goes with the list. */
export const FEEDBACK_ANSWER_RULE =
  "Answer EACH feedback below in your delivery `summary`, one line per tag: `[f:abc123] yes|no: proof` (commit, file:line or screenshot). A delivery with a tag left unanswered is refused.";
