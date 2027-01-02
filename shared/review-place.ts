/**
 * WHERE A CARD IN REVIEW STANDS: it asks a person for something, or it goes on by itself.
 *
 * Built on the same list of stops the automatic land reads (`land-stops.ts`), so a card never says it goes on
 * while the land refuses it for a reason nobody is working on. The rule of thumb for every wait: it is `moving`
 * only when a fact says somebody is coming (a check run, a reviewer, an agent); with nobody coming it is `you`.
 *
 * Pure: the caller reads the facts, this module only decides. Words come from the i18n keys, never from here.
 */
import { landStops, type AutoLandBoard, type AutoLandCard, type AutoLandComment, type LandStop } from "./land-stops";
import { askClassNeedsPerson, parseAskClass } from "./ask-class";
import { agentAskInThread } from "./workflow";

/** `always`: every finished piece of work waits for a person. `needed`: the board merges by itself. */
export type DecideWhen = "needed" | "always";

/** Read off the board's own merge switch: nothing new is stored and no board changes value. */
export const decideWhenOf = (autoMerge: boolean): DecideWhen => (autoMerge ? "needed" : "always");

/** What the land reads off a card, plus who is coming for it. An absent fact means "nobody". */
export interface ReviewFacts extends AutoLandCard {
  /** A reviewer's delegated sight-ok stands. */
  delegated?: boolean;
  /** An agent's turn is live on the card. */
  turnLive?: boolean;
  /** A person already said yes and the land is on its way. */
  approved?: boolean;
  /** A run of the checks is queued for the delivered commit. */
  checksQueued?: boolean;
  /** A red bar goes back to the agent without anybody asking. */
  redGoesBack?: boolean;
  /** An independent review will pass on this card (scheduled, reconciler, or a verdict round). */
  reviewerComes?: boolean;
  /** The land or the reviewer left the delivered commit to a person (reserved place, not a technical delivery). */
  leftToPerson?: boolean;
  /** The delivered commit conflicts with main. */
  conflicting?: boolean;
  /** The capped conflict rounds did not resolve it. */
  conflictStuck?: boolean;
  /** Main is red and this card is not its repair. */
  mainRed?: boolean;
  /** The automatic land of this commit was tried and fell; it is not offered again. */
  landFailed?: boolean;
  /** An open question for a person that is not in `humanAsk` (a waits line, a question block). */
  question?: string | null;
}

/** Opening words of the note the card's ceiling leaves (`card-spend-cap.ts`), in the thread and in `human_ask`. */
export const CARD_CAP_NOTE_PREFIX = "Tetto della card:"; // allow-italian: user-facing board comment

/** How many launches a card used up before the ceiling stopped it, read off its `human_ask`; null when that is not why it waits. */
export function launchesSpent(humanAsk: string | null | undefined): string | null {
  const text = (humanAsk ?? "").trim();
  return text.startsWith(CARD_CAP_NOTE_PREFIX) ? /^\s*(\d+)/.exec(text.slice(CARD_CAP_NOTE_PREFIX.length))?.[1] ?? null : null;
}

/** Why its last launch ended, as the same note says it; null when nobody wrote it down. */
export function lastLaunchCause(humanAsk: string | null | undefined): string | null {
  const cause = launchesSpent(humanAsk) === null ? null : /ultima causa: ([\s\S]+?)\.* Non riparte da sola/.exec(humanAsk!)?.[1]?.trim(); // allow-italian: matched against the server's note
  return cause && cause !== "non scritta" ? cause : null; // allow-italian: matched against the server's note
}

export type ReviewAskCode =
  | "question" | "spent" | "asks_to_look" | "approve" | "taken" | "bounce_cap" | "you_wrote" | "conflict_resolved"
  | "conflict_stuck" | "reserved" | "land_failed" | "run_error" | "open_steps" | "checks_red" | "checks_missing"
  | "look" | "review_yours" | "no_reviewer";

export type ReviewAtCode =
  | "approved" | "agent_answering" | "agent_working" | "conflict" | "checks" | "checks_queued"
  | "checks_red_back" | "review" | "main_red" | "queued";

export type ReviewDecision = {
  /** Does approving merge the work? With the board's switch off it closes the card and the work stays on its branch. */
  lands: boolean;
} & (
  /** `question` is the asker's own words when there are some, to show instead of the code's sentence. */
  | { section: "you"; code: ReviewAskCode; question: string | null; tries?: string }
  | { section: "moving"; code: ReviewAtCode }
);

/** Stops that end with a person's yes, whatever else is pending. */
const PERSON_APPROVES: readonly LandStop[] = ["intent_off", "approval_by_person", "board_off", "no_bar", "no_ci_row", "no_delivery"];

/** `null` for a card that is not in review. */
export function decideReview(card: ReviewFacts, board: AutoLandBoard, thread: ReadonlyArray<AutoLandComment>): ReviewDecision | null {
  if (card.status !== "review" || card.archived) return null;
  const lands = board.autoMerge && !!card.deliveryBranch;
  const you = (code: ReviewAskCode, question: string | null = null): ReviewDecision => ({ section: "you", code, question, lands });
  const moving = (code: ReviewAtCode): ReviewDecision => ({ section: "moving", code, lands });
  const stops = landStops(card, board, thread, card.delegated);
  const has = (...codes: LandStop[]) => codes.some((c) => stops.includes(c));
  const redBar = card.checksState === "fail";
  const barWait = (): ReviewDecision => {
    if (card.checksState === "running") return moving("checks");
    if (card.checksQueued) return moving("checks_queued");
    if (redBar) return card.redGoesBack ? moving("checks_red_back") : you("checks_red");
    return you("checks_missing");
  };

  // 0. Out of launches: nobody starts it again by itself. Asked as a choice, never with the ceiling's own accounts.
  const tries = launchesSpent(card.humanAsk);
  if (tries !== null) return { section: "you", code: "spent", question: null, lands, tries };

  // 1. A question a person owns. A `system` ask is the server's wording: it can hold the card, never be quoted as the question.
  const asked = agentAskInThread(thread) ?? card.question?.trim();
  if (asked) return you("question", asked);
  if (has("asks_person")) {
    const cls = parseAskClass(card.humanAskClass);
    return cls && askClassNeedsPerson(cls) === null ? you("asks_to_look") : you("question", card.humanAsk!.trim());
  }

  // 2. A person already decided: only the land is left.
  if (card.approved) {
    if (card.mainRed) return moving("main_red");
    return redBar && !card.turnLive ? barWait() : moving("approved");
  }

  // 3. What a person did, or what was left to one.
  if (card.held) return you("taken");
  if (has("bounce_cap")) return you("bounce_cap");
  if (has("person_spoke")) return card.turnLive ? moving("agent_answering") : you("you_wrote");
  if (has("conflict_asks")) return you("conflict_resolved");
  if (card.conflictStuck || (card.conflicting && card.owners?.conflict === "person")) return you("conflict_stuck");
  if (card.leftToPerson) return you("reserved");
  if (card.landFailed) return you("land_failed");

  // 4. Somebody is on it.
  if (card.turnLive) return moving("agent_working");
  if (card.conflicting) return moving("conflict");

  // 5. A broken delivery nobody is working on.
  if (has("run_error")) return you("run_error");
  if (has("open_steps")) return you("open_steps");

  // 6. The checks, before the approval: nobody is asked to approve a bar that is still running.
  if (card.checksState === "running") return moving("checks");
  if (board.declaredChecks > 0 && card.checksState !== "pass") return barWait();

  // 7. The approval is a person's.
  if (has("review_by_person")) return you("review_yours");
  // While the reviewer is still to look, the card is the reviewer's: the approval comes after.
  if (has(...PERSON_APPROVES)) return card.reviewerComes && has("no_review_row", "no_verdict", "no_delivery") ? moving("review") : you("approve");
  if (has("visible_or_red", "not_invisible") && card.labels.some((l) => l.label === "visibile")) return you("look");
  if (has("not_invisible")) return you("approve");

  // 8. Waits that end by themselves, only while somebody is coming.
  if (has("no_review_row", "no_verdict")) return card.reviewerComes ? moving("review") : you("no_reviewer");
  if (has("approval_after_verdict", "work_asks")) return you("approve");
  if (has("bar_incomplete", "stale_checks")) return barWait();
  if (card.mainRed) return moving("main_red");
  return stops.length === 0 ? moving("queued") : you("approve");
}
