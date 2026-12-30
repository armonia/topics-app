/**
 * WHY THE AUTOMATIC LAND STOPS, every reason in one ordered list.
 *
 * The merge (`autoLandVerdict`) and the card's place in Review (`review-place.ts`) read THIS list, so a card cannot
 * say it goes on by itself while the land refuses it. The land takes the first stop; the place reads them all,
 * because a later one can be a person's while the first is only a wait.
 */
import type { AutoMergeIntent, StepOwners } from "./step-owners";
import { agentAskInThread, askNeedsPerson } from "./workflow";
import { whoCloses } from "./task-labels";
import { commentAuthorLabel } from "./comment-author";
import { isCiEvidenceCheck, isPersonSpeech, isThreadSpeech, type CheckRun } from "./board";

/** What the verdict reads off the card, and nothing else. */
export interface AutoLandCard {
  status: string;
  archived?: boolean;
  labels: ReadonlyArray<{ label: string }>;
  /**
   * Per-card override of the board's switch (`board` is the default, follow
   * it). `yes` lands even with the board's switch off, as long as the board
   * declares its own bar; `no` stays in review even with the switch on. Either
   * way everything below (the `invisibile` label, the whole bar green,
   * `classifyDelivery`'s file-based reading in `decide()`) still applies —
   * this only replaces the one line that reads the board's switch.
   */
  autoMergeIntent?: AutoMergeIntent;
  /** Who does each step, in force on this card (KANBAN-RECON-03); absent = nobody chose anything. */
  owners?: StepOwners;
  /** A person took the card. */
  held?: boolean;
  /** The commit a person marked as reviewed (`review = person`). */
  personReviewOk?: string | null;
  /** `conflict = ai_ask` and the AI resolved one: a person says yes before it lands. */
  conflictAsked?: boolean;
  checksState: "running" | "pass" | "fail" | "unknown" | null;
  checksCommit: string | null;
  checks: ReadonlyArray<Pick<CheckRun, "ok"> & Partial<Pick<CheckRun, "cmd" | "skipped">>> | null;
  deliveryBranch: string | null;
  deliveryCommit: string | null;
  humanAsk?: string | null;
  /** What its agent asked while it worked and nobody answered yet: the answer can change the work. */
  openQuestions?: readonly unknown[];
  /** Holds the question line of the bounce cap (`tasks/review-bounce.ts`). */
  description?: string | null;
  /** A waits line of the description names an owner of this install: the card says «your turn», so nothing lands it. */
  waitsOnOwner?: boolean;
  /** The class the question was asked under (`shared/ask-class.ts`). */
  humanAskClass?: string | null;
  /** A run that ended on an error (a quota stop with half a commit): never a clean delivery. */
  dispatchError?: string | null;
  /** When the card entered review; a person's comment after it is read as a word on THIS delivery. */
  reviewAt?: string | null;
  /** Direct steps still open: closing the parent would leave them unreachable. */
  subtaskCount?: number;
  subtaskDoneCount?: number;
}

export interface AutoLandBoard {
  /** The board's "merge on Done" switch. */
  autoMerge: boolean;
  /** How many commands the board declares in its bar. */
  declaredChecks: number;
  /**
   * The board runs the scheduled review (`scheduled-review.ts`): no card lands alone without that
   * review's own row in the bar, naming the commit, and a technical card needs no `invisibile` label.
   */
  scheduledReview?: boolean;
  /**
   * An automatic merge needs a positive verdict from a reviewer that is not the author, on the
   * commit that lands (a person's "reviewed" stands in when `review = person`).
   */
  requireVerdict?: boolean;
}

/** The bar row the scheduled review writes for the commit it judged fit to land. */
/**
 * The one reason `autoLandVerdict` gives for a bar that measured a commit the
 * card no longer delivers: `tryLand` matches on it to write the stale-checks
 * note a human-intent card already gets (`stale-checks-note.ts`), so the
 * auto-land path is not mute about the same stuck state (card a9093b8e, giro 4).
 */
export const STALE_CHECKS_REASON = "the bar measured another commit than the delivered one";

export const SCHEDULED_REVIEW_PREFIX = "scheduled-review:";
export const scheduledReviewCmd = (commit: string): string => `${SCHEDULED_REVIEW_PREFIX}${commit.slice(0, 8).toLowerCase()}`;

export interface AutoLandComment {
  author?: string | null;
  content: string;
  kind?: string | null;
  createdAt?: string | null;
  quiet?: boolean | null;
}

export type AutoLandVerdict = { ok: true } | { ok: false; reason: string };

/** Same commit, whether one side is abbreviated or not. */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? "").trim().toLowerCase();
  const y = (b ?? "").trim().toLowerCase();
  if (x.length < 7 || y.length < 7) return false;
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * A person's word on the card since it entered review ("do not land", a
 * question, an "ok, but"): whoever wrote it is waiting for an answer, not for a
 * merge. A `quiet` note is the one gesture that says "not addressed to the agent".
 * With no review stamp, only a person speaking LAST counts.
 */
export function personSpokeSinceReview(reviewAt: string | null, thread: ReadonlyArray<AutoLandComment>): boolean {
  const byPerson = isPersonSpeech;
  if (reviewAt) return thread.some((c) => byPerson(c) && !!c.createdAt && c.createdAt >= reviewAt);
  for (let i = thread.length - 1; i >= 0; i--) {
    const c = thread[i]!;
    if (!isThreadSpeech(c)) continue;
    const who = commentAuthorLabel(c.author).kind;
    if (who === "system" || who === "dispatcher" || who === "verifier") continue;
    return byPerson(c);
  }
  return false;
}

/** Start of the question line; deduplication and cleanup key on it, never on the counter. */
export const BOUNCE_ASK_MARKER = " — Questa card è già tornata in lavoro"; // allow-italian: matches the parked-wait text; allow-emdash: separator of the aspetta line

const isAskLine = (l: string) => l.startsWith("aspetta: ") && l.includes(BOUNCE_ASK_MARKER); // allow-italian: the wait line agents write, matched by value

/** Is the card waiting for a person because the cap refused a send back? Nothing may bounce or land it until one moves it. */
export const isHeldByBounceCap = (description: string | null | undefined): boolean => (description ?? "").split("\n").some(isAskLine);

/** The English sentence of each stop, for the server log; the order of `landStops` is the order of the refusals. */
export const LAND_STOP_REASONS = {
  not_in_review: "the card is not in review",
  held: "a person took the card",
  intent_off: "the card's own auto-merge intent is off",
  approval_after_verdict: "the approval asks a person after the AI's verdict",
  approval_by_person: "the approval is a person's",
  work_asks: "the AI's work waits for a person's yes",
  conflict_asks: "the AI resolved a conflict and asks a person before landing",
  review_by_person: "the review is a person's and they have not cleared this commit",
  board_off: "the board's automatic merge is off",
  no_bar: "the board declares no bar",
  visible_or_red: "the card is visible or its bar is not green",
  delegated_red: "the bar is not green",
  not_invisible: "the card is not invisible with a green bar",
  bar_incomplete: "the bar is not green in full",
  no_ci_row: "the board has no green CI row of its own",
  no_delivery: "the delivery has no branch and commit of its own",
  no_review_row: "the scheduled review has not cleared this commit",
  stale_checks: STALE_CHECKS_REASON,
  no_verdict: "no independent review has cleared this commit",
  asks_person: "the card asks the person something",
  bounce_cap: "the bounce cap left the card waiting for a person",
  waits_on_owner: "a waits line of the description leaves the card to a person",
  run_error: "the run ended on an error: the delivery may be partial",
  person_spoke: "a person wrote on the card after it entered review",
  agent_asks: "the agent's last word is a question",
  open_steps: "the card still has open steps",
} as const;

export type LandStop = keyof typeof LAND_STOP_REASONS;

/** Every reason this card does not land by itself, the land's own first. Empty = it lands. */
export function landStops(
  card: AutoLandCard,
  board: AutoLandBoard,
  thread: ReadonlyArray<AutoLandComment>,
  /** An independent reviewer's delegated sight-ok stands (the board's switch is on): the card needs no `invisibile` label. */
  delegated = false,
): LandStop[] {
  if (card.status !== "review" || card.archived) return ["not_in_review"];
  const stops: LandStop[] = [];
  const stop = (when: unknown, code: LandStop) => { if (when) stops.push(code); };
  stop(card.held, "held");
  const intent = card.autoMergeIntent ?? "board";
  stop(intent === "no", "intent_off");
  const o = card.owners;
  stop(intent === "ai_ask" || o?.approval === "ai_ask", "approval_after_verdict");
  stop(o?.approval === "person", "approval_by_person");
  stop(o?.work === "ai_ask" || o?.review === "ai_ask", "work_asks");
  stop(card.conflictAsked, "conflict_asks");
  const personReviewed = !!card.personReviewOk && sameCommit(card.personReviewOk, card.deliveryCommit);
  stop(o?.review === "person" && !personReviewed, "review_by_person");
  stop(intent === "board" && !board.autoMerge, "board_off");
  // A board with no bar has nothing that could be green: `null` is not a pass.
  stop(board.declaredChecks < 1, "no_bar");
  const labels = card.labels.map((l) => l.label);
  if (board.scheduledReview) {
    // The review's own judgement stands in for the label: only a card a person must see is excluded.
    stop((labels.includes("visibile") && !delegated) || card.checksState !== "pass", "visible_or_red");
  } else if (delegated) {
    stop(card.checksState !== "pass", "delegated_red");
  } else stop(whoCloses(labels, card.checksState) !== "conductor", "not_invisible");
  // "Whole": every command the board declares has a row, and every row is ok. The review's row is not a declared one.
  const all = card.checks ?? [];
  const runs = all.filter((r) => !(r.cmd ?? "").startsWith(SCHEDULED_REVIEW_PREFIX));
  stop(runs.length < board.declaredChecks || !all.every((r) => r.ok), "bar_incomplete");
  // A "yes" on a board whose switch is off needs the board's own CI: at least one green, measured `github-ci:` row (a skipped row measured nothing).
  stop(intent === "yes" && !board.autoMerge && !all.some((r) => isCiEvidenceCheck({ cmd: r.cmd ?? "" }) && r.ok && !r.skipped), "no_ci_row");
  const delivered = !!card.deliveryBranch && !!card.deliveryCommit;
  stop(!delivered, "no_delivery");
  const reviewed = delivered && all.some((r) => r.cmd === scheduledReviewCmd(card.deliveryCommit!) && r.ok);
  stop(board.scheduledReview && delivered && !reviewed, "no_review_row");
  // The bar must describe what is about to land, not an earlier round.
  stop(delivered && !sameCommit(card.checksCommit, card.deliveryCommit), "stale_checks");
  // Author and judge are never the same: without an independent verdict on THIS commit nothing merges by itself.
  stop(board.requireVerdict && !delegated && !(o?.review === "person" && personReviewed) && !reviewed, "no_verdict");
  // Only a question that belongs to a person (copy to see, money, public, real people, irreversible)
  // holds the land. "ok?" and a technical choice do not: the system takes it (`askNeedsPerson`, shared/workflow.ts).
  stop(askNeedsPerson(card.humanAsk ?? "", card.humanAskClass), "asks_person");
  stop(isHeldByBounceCap(card.description), "bounce_cap");
  stop(card.waitsOnOwner, "waits_on_owner");
  stop((card.dispatchError ?? "").trim(), "run_error");
  stop(personSpokeSinceReview(card.reviewAt ?? null, thread), "person_spoke");
  stop(agentAskInThread(thread) || card.openQuestions?.length, "agent_asks");
  stop((card.subtaskCount ?? 0) > (card.subtaskDoneCount ?? 0), "open_steps");
  return stops;
}

export function autoLandVerdict(
  card: AutoLandCard,
  board: AutoLandBoard,
  thread: ReadonlyArray<AutoLandComment>,
  delegated = false,
): AutoLandVerdict {
  const first = landStops(card, board, thread, delegated)[0];
  return first ? { ok: false, reason: LAND_STOP_REASONS[first] } : { ok: true };
}
