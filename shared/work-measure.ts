/**
 * TIME AGAINST ESTIMATE, computed in one place.
 *
 * A piece of work (a card, a sub-agent) has a clock and, when the history says
 * enough, an estimate fixed at departure. The server writes both; every surface
 * reads them through `workMeasure`, so two of them cannot disagree.
 *
 * The estimate moves ONCE. It used to be raised again each time the elapsed
 * time reached it, so no card could ever be late: past the one revision the
 * work runs over, and the measure says by how much.
 */
import { MIN_ESTIMATE_SAMPLES, valueAt, type EstimateBasis } from "./task-countdown";

/**
 * Where in the first estimate the card is checked, once. Walk-forward on the
 * 2,097 cards closed by 23/12: at one half almost every card that got there was
 * revised (1,175 of 1,179) and 505 of them then finished within the first
 * figure; at three quarters 901 are, and 231.
 */
const REVISE_AT = 0.75;

/**
 * The revised figure is what this share of the closed cards that were still at
 * work at that point stayed under: a card that got there is like those, not like all of them.
 */
const REVISION_SHARE = 0.8;

/** The estimate of one piece of work, whole from the start: when its revision is due, and to what. */
export interface EstimatePlan {
  firstMs: number;
  /** The work done at which the figure is raised; null = the history gives no reason to. */
  reviseAtMs: number | null;
  revisedMs: number | null;
}

/** The plan a piece of work leaves with. Pure in the history: written once, it needs no later read. */
export function estimatePlan(basis: EstimateBasis): EstimatePlan {
  const firstMs = basis.departureMs;
  const at = Math.round(firstMs * REVISE_AT);
  const lasted = basis.historyMs.filter((ms) => ms > at);
  // Too few to read from: the time left is taken equal to the time spent (Gott's delta-t argument).
  const revisedMs = lasted.length >= MIN_ESTIMATE_SAMPLES ? valueAt(lasted, REVISION_SHARE) : 2 * at;
  return revisedMs > firstMs ? { firstMs, reviseAtMs: at, revisedMs } : { firstMs, reviseAtMs: null, revisedMs: null };
}

/** Why a clock is stopped while its run is open: a question, a permission, or the machine froze it. */
export type WorkHoldReason = "question" | "permission" | "load";

/** The clock of a piece of work as the server stores it. Dates are ISO. */
export interface WorkClock {
  /** Work booked so far. */
  bookedMs: number;
  /** Start of the open stretch; absent = the clock is stopped. */
  since?: string | null;
  plan?: EstimatePlan | null;
}

/** Work done by `now`: what is booked plus the open stretch. The waits are in neither. */
export function workedMs(clock: Pick<WorkClock, "bookedMs" | "since">, now: number): number {
  const since = clock.since ? Date.parse(clock.since) : NaN;
  return Math.max(0, clock.bookedMs) + (Number.isFinite(since) ? Math.max(0, now - since) : 0);
}

export interface WorkMeasure {
  workedMs: number;
  /** Null without an estimate: no figure beats a made-up one. */
  estimate: {
    firstMs: number;
    /** The figure in force: the first one, or the revised one once its point is reached. */
    currentMs: number;
    revised: boolean;
    /** Exactly one of the two is above zero, but on the instant the figure is reached. */
    leftMs: number;
    overMs: number;
  } | null;
}

export function workMeasure(clock: WorkClock, now: number): WorkMeasure {
  const worked = workedMs(clock, now);
  const plan = clock.plan;
  if (!plan || !(plan.firstMs > 0)) return { workedMs: worked, estimate: null };
  const revised = plan.reviseAtMs !== null && plan.revisedMs !== null && worked >= plan.reviseAtMs;
  const currentMs = revised ? plan.revisedMs! : plan.firstMs;
  return {
    workedMs: worked,
    estimate: { firstMs: plan.firstMs, currentMs, revised, leftMs: Math.max(0, currentMs - worked), overMs: Math.max(0, worked - currentMs) },
  };
}

/** The clock of a card as it travels on the wire: each field only while it has something to say. */
export interface CardWorkFields {
  /** Work booked so far, over every turn. Worked by now = this plus the time since `workSince`: read it through `workedMs`. */
  agentMs?: number;
  /** Start of the open stretch; absent while the clock is stopped. */
  workSince?: string;
  /** The run is open and waits: since when, for what. */
  workHeld?: { since: string; reason: WorkHoldReason };
  /** What the card left with. Absent = it has no first estimate, and none is made up. */
  estimate?: EstimatePlan;
  /** The work done each time its agent stopped and was sent on again, in order: the time never started over. */
  workCuts?: number[];
}

export function cardClock(card: CardWorkFields): WorkClock {
  return { bookedMs: card.agentMs ?? 0, since: card.workSince ?? null, plan: card.estimate ?? null };
}

export interface RunningSummary {
  /** Cards in progress. */
  count: number;
  /** The one that finishes first among those still within their estimate; null when none is. */
  nearestLeftMs: number | null;
  /** How many are past their estimate. */
  over: number;
}

/**
 * What a list of cards in progress says as a whole. The surfaces that show a
 * count of work in progress read it, so they agree. A card with no estimate
 * adds to the count and to nothing else.
 */
export function summarizeRunning(cards: readonly CardWorkFields[], now: number): RunningSummary {
  let nearestLeftMs: number | null = null;
  let over = 0;
  for (const card of cards) {
    const { estimate } = workMeasure(cardClock(card), now);
    if (!estimate) continue;
    if (estimate.overMs > 0) over += 1;
    else nearestLeftMs = nearestLeftMs === null ? estimate.leftMs : Math.min(nearestLeftMs, estimate.leftMs);
  }
  return { count: cards.length, nearestLeftMs, over };
}
