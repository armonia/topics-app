/**
 * The forecast of a big card (milestones with the same title in one project):
 * wire types and the pure math. The server computes, the screens only read.
 */

/** Days of the trend series, oldest first, today last. */
export const TREND_DAYS = 14;
/** The pace is read from the closures of the last four days, cut in blocks of four hours. */
export const PACE_WINDOW_MS = 4 * 86_400_000;
export const PACE_BLOCK_MS = 4 * 3_600_000;
const CONFIDENCE = 0.9;
/** Past six months there is no date to give. */
const HORIZON_BLOCKS = 180 * 6;

/** The first estimate is written once, so it waits for a pace worth keeping: this many closures in the window... */
const FIRST_ETA_CLOSURES = 10;
/** ...or, on a small big card, as many as are still open, and never fewer than this. */
const FIRST_ETA_MIN_CLOSURES = 3;
/** A burst of a few hours is not a pace: the closures must reach back at least this far. */
const FIRST_ETA_MIN_HISTORY_MS = 86_400_000;

/**
 * A queue an open card sits in. A key, not a sentence: the screen names it.
 * The brake is only this label and its hours: nothing is stopped or moved.
 */
export type BrakeQueue =
  | "waiting_person" | "review" | "blocked" | "waiting_condition" | "queued" | "backlog" | "stalled";

export interface ForecastBrake { label: BrakeQueue; hours: number }

export interface ForecastTrends {
  /** Cards closed per day. */
  closedPerDay: number[];
  /** Median hours from open to close of the cards closed that day; null = none closed. */
  lifeHours: (number | null)[];
  /** Share of the review exits of that day that went back to work; null = no exit. */
  bounceShare: (number | null)[];
}

export interface ForecastBranch {
  /** null = the branch of the cards with no area. */
  areaId: string | null;
  area: string | null;
  done: number;
  total: number;
  working: number;
  waiting: number;
}

export interface PlanForecast {
  projectId: string;
  title: string;
  done: number;
  total: number;
  working: number;
  waiting: number;
  branches: ForecastBranch[];
  /** When every card is closed, with 90% confidence; null = closed, or no pace to read. */
  eta90: string | null;
  /** The first eta90 read from enough history (`enoughForFirstEta`); null until then. */
  firstEta90: string | null;
  /** eta90 (or the real end) minus the first estimate, in hours; positive = late. */
  delayHours: number | null;
  /** Set when every card is closed. */
  doneAt: string | null;
  /** Real end minus first estimate, in hours; only once closed. */
  errorHours: number | null;
  brake: ForecastBrake | null;
  trends: ForecastTrends;
  computedAt: string;
  /** The last computation failed: the other fields are the last good ones. */
  failed: boolean;
}

/**
 * How many blocks until `remaining` cards are closed, at 90%. Each future block
 * closes as many cards as one of the past blocks, drawn at random: idle nights
 * and batch landings weigh as often as they happened. The distribution is
 * convolved exactly, so the same history always gives the same date.
 * null = nothing closed in the window, or past the horizon.
 */
export function blocksAt90(pastBlocks: readonly number[], remaining: number): number | null {
  if (remaining <= 0) return 0;
  if (!pastBlocks.some((n) => n > 0)) return null;
  const share = new Map<number, number>();
  for (const n of pastBlocks) share.set(n, (share.get(n) ?? 0) + 1 / pastBlocks.length);
  const steps = [...share];
  // open[j] = probability of exactly j closed so far; what reaches `remaining` leaves for `reached`.
  let open = new Float64Array(remaining);
  let next = new Float64Array(remaining);
  open[0] = 1;
  let reached = 0;
  for (let block = 1; block <= HORIZON_BLOCKS; block++) {
    next.fill(0);
    for (let j = 0; j < remaining; j++) {
      const p = open[j]!;
      if (p === 0) continue;
      for (const [n, q] of steps) {
        if (j + n >= remaining) reached += p * q;
        else next[j + n]! += p * q;
      }
    }
    if (reached >= CONFIDENCE - 1e-9) return block;
    [open, next] = [next, open];
  }
  return null;
}

const inPaceWindow = (at: number, nowMs: number): boolean => at <= nowMs && nowMs - at < PACE_WINDOW_MS;

/** Is the history long enough for the estimate of today to be kept as the first one? */
export function enoughForFirstEta(closedAtMs: readonly number[], remaining: number, nowMs: number): boolean {
  const closed = closedAtMs.filter((at) => inPaceWindow(at, nowMs));
  if (!closed.some((at) => nowMs - at >= FIRST_ETA_MIN_HISTORY_MS)) return false;
  return closed.length >= Math.min(FIRST_ETA_CLOSURES, Math.max(FIRST_ETA_MIN_CLOSURES, remaining));
}

/** The date `remaining` cards are closed by, at 90%, from the closure times seen so far. */
export function eta90Of(closedAtMs: readonly number[], remaining: number, nowMs: number): number | null {
  const blocks = new Array<number>(PACE_WINDOW_MS / PACE_BLOCK_MS).fill(0);
  for (const at of closedAtMs) {
    if (inPaceWindow(at, nowMs)) blocks[Math.floor((nowMs - at) / PACE_BLOCK_MS)]!++;
  }
  const k = blocksAt90(blocks, remaining);
  return k === null || k === 0 ? null : nowMs + k * PACE_BLOCK_MS;
}
