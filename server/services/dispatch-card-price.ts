/**
 * WHAT ONE MORE CARD WEIGHS IN MEMORY DEPENDS ON WHAT ITS BOARD MAKES IT RUN.
 *
 * The admission gate priced every card at the same figure: the median of the
 * recent check-round peaks, held between 4 and 6 GB. That list is fed only by
 * the pre-review checks the server itself launches, so on a machine where no
 * board launches any it is empty for good and the figure is its floor, 4.0 GB:
 * a constant dressed as a measurement. The floor line then sits at 6 + 4 = 10 GB.
 *
 * MEASURED 26/10/2026, the day the queue stood still for hours:
 *
 *  - the line is out of reach, whatever a card costs. The lowest reading of the
 *    last two minutes (`held2m`) was at or above 10 GB in 0.3% of the 3 799
 *    samples of 24-26/10, at or above 7 GB in 3.1%, at or above 6 GB (the floor
 *    alone) in 6.9%. The other applications hold the RAM: Helium 3.7, the Jarvis
 *    gateway 3.2, Claude 3.0, Beeper 2.0.
 *  - the floor itself is right. Share of samples with sustained swap, by the
 *    held reading: 3-4 GB 46%, 4-5 GB 21%, 5-6 GB 9%, 6-7 GB 7%, 7+ GB 4%. The
 *    knee is at 5 GB.
 *  - the 4.0 is right for a card that runs the repo gates: 22 check rounds of
 *    24-26/10 peaked at p50 1.5, p90 4.0, p95 4.3, max 4.8 GB (sampled every
 *    70 s, so a lower bound). Knee 5 + p95 4.3 = 9.3, under the 10 GB line.
 *  - but 27 of the 46 cards started since 24/10 belong to the `attilio` board,
 *    which works IN PLACE on a folder that is not a repository and declares no
 *    local check. Such a card has no gate to burst: the live process tree of
 *    the whole server with six sessions open stayed at 0.65-0.93 GB, children
 *    of the server never above 41 MB (gh, osascript).
 *
 * So the price is the board's, not the machine's: a board that works in place
 * and runs no local check prices its cards at the agent and its light commands
 * (`reservationForRuntime`, the figure the no-check exemption already reserves),
 * everything else keeps the price list. A card flagged heavy keeps the price
 * list wherever it lives: it is the one that takes the machine by itself. The
 * floor and its two-minute window are untouched: they are the part that keeps
 * the Mac out of swap.
 *
 * AND ONCE THE BOARD'S CARDS HAVE BEEN WEIGHED, THE WEIGHT WINS over both
 * constants (`dispatch-card-weight.ts`): a board that ran three cards in the
 * last 72 hours prices the next one at what they measured. A heavy card still
 * pays the list.
 */
import { estimatedAgentMemCost, isCiEvidenceCheck, reservedCost, type ReviewCheck } from "../../shared/board";
import { boardHasNoLocalChecks, reservationForRuntime } from "./dispatch-no-check-exemption";

export type CardWeight = "light" | "standard";

/** The part of a card that decides its weight on top of its board's. */
export interface CardPriceTask {
  projectId?: string | null;
  dispatchWeight?: string | null;
}

/** The part of a board's settings that decides how much its cards weigh. */
export interface CardPriceBoard {
  dispatchUseWorktree: boolean;
  reviewChecks: readonly ReviewCheck[];
}

/**
 * No local check can burst past the agent. Two kinds of board qualify:
 *
 *  - in place with no local check: nothing is delivered through a branch;
 *  - a worktree board whose checks are ALL pull request CI evidence rows
 *    (`github-ci:*`), at least one declared. The board says where its heavy
 *    gates (typecheck, lint, unit, e2e) run: on GitHub, not on this Mac. What
 *    stays local is the fast static guard (`gates:fast`, seconds, a few hundred
 *    MB), which is the agent's own light command. Read from the board's
 *    settings, never from a project name: the same board turned back to local
 *    checks is standard again.
 *
 * A worktree board with NO declared check keeps the dearer price: it says
 * nothing about where its gates run, so the repo gates are assumed local.
 * A board with a local check runs it on this machine, in place or not.
 */
export function cardWeightOf(board: CardPriceBoard | null | undefined, dispatchWeight?: string | null): CardWeight {
  if (!board || dispatchWeight === "heavy") return "standard";
  if (!boardHasNoLocalChecks(board.reviewChecks)) return "standard";
  return !board.dispatchUseWorktree || board.reviewChecks.some(isCiEvidenceCheck) ? "light" : "standard";
}

export function createCardPrices(deps: {
  /** The recent per-card check peaks, in GB (`recentCardMemPeaksGB`). */
  peaks(): readonly number[];
  isCliRuntime(): boolean;
  board(projectId: string): CardPriceBoard | null | undefined;
  taskOf(taskId: string): CardPriceTask | null | undefined;
  /** The board's measured card weight in GB, or null while it has too few cards (`measuredGB`). */
  measured?(projectId: string): number | null;
  /** What a card weighed on this machine across every board, or null while unmeasured (`machineMeasuredGB`). */
  machineMeasured?(): number | null;
  /**
   * What the process tree of THIS card holds right now, in GB, or null while it
   * has no measured tree. The kernel's available-memory reading already
   * excludes these pages, so the reserve must not charge them a second time.
   */
  observedGB?(taskId: string): number | null;
  /**
   * THE LIVE WEIGHT of the card's own processes (`server/lib/card-live-weight.ts`):
   * what they hold now and the highest they reached in this flight, in GB, or
   * null while the card has no reading. When present it replaces both the
   * price and `observedGB`: the reserve is the growth still possible, the
   * observed peak (the card's own, or its board's when higher) minus what the
   * kernel already counts as taken.
   */
  live?(taskId: string): { memGB: number; peakMemGB: number } | null;
}) {
  const safeBoard = (projectId: string | null | undefined): CardPriceBoard | null => {
    if (!projectId) return null;
    try { return deps.board(projectId) ?? null; } catch { return null; }
  };
  const safePeaks = (): readonly number[] => { try { return deps.peaks(); } catch { return []; } };

  /** Light or standard, for a card of that board; unknown reads standard. */
  function weightFor(projectId?: string | null, dispatchWeight?: string | null): CardWeight {
    return cardWeightOf(safeBoard(projectId), dispatchWeight);
  }

  /** One more card of that board, in GB. No board in hand means the dearer price. */
  function priceFor(projectId?: string | null, dispatchWeight?: string | null): number {
    if (dispatchWeight !== "heavy" && projectId) {
      let measured: number | null = null;
      try { measured = deps.measured?.(projectId) ?? null; } catch { /* unmeasured: the board's kind decides */ }
      if (measured != null && Number.isFinite(measured) && measured > 0) return measured;
    }
    if (!projectId && dispatchWeight !== "heavy") {
      // No board in hand (the machine-wide verdict): the cards measured here beat
      // the list's 4 GB floor. Never under the agent and its light commands,
      // the figure measured on the live server (p95 1,04 GB native).
      let machineGB: number | null = null;
      try { machineGB = deps.machineMeasured?.() ?? null; } catch { /* unmeasured: the list */ }
      if (machineGB != null && Number.isFinite(machineGB) && machineGB > 0) return Math.max(reservationForRuntime(deps.isCliRuntime()), machineGB);
    }
    if (weightFor(projectId, dispatchWeight) === "light") return reservationForRuntime(deps.isCliRuntime());
    return estimatedAgentMemCost(safePeaks());
  }

  /**
   * What the local turns in flight have reserved, each at the price of its own
   * board and for the whole life of the turn (`reservedCost` says why).
   */
  function reservedMemGB(launches: readonly (readonly [taskId: string, at: number])[], now: number): number {
    // Per card: its price minus what ITS OWN tree already shows in the measure,
    // never below zero and never credited to another card. A card with no
    // measured tree keeps its full price.
    let total = 0;
    for (const [taskId, at] of launches) {
      let task: CardPriceTask | null | undefined = null;
      try { task = deps.taskOf(taskId); } catch { /* an unknown card reads standard */ }
      const live = liveReserveGB(taskId, task);
      if (live != null) { total += live; continue; }
      const price = priceFor(task?.projectId, task?.dispatchWeight);
      let observed: number | null = null;
      try { observed = deps.observedGB?.(taskId) ?? null; } catch { /* unmeasured: full price */ }
      const seen = observed != null && Number.isFinite(observed) && observed > 0 ? observed : 0;
      total += reservedCost([at], { coreUnits: 0, memGB: Math.max(0, price - seen) }, now).memGB;
    }
    return total;
  }

  /**
   * The reserve of ONE card from its live weight, or null when it has none.
   * Expected peak = the card's own observed peak, or its board's measured
   * weight when that is higher (a card that has not reached its checks yet
   * will). A board with no measured card yet expects its price: the only place
   * a figure that is not this card's own can still enter, and only until the
   * board's first cards have been weighed.
   */
  function liveReserveGB(taskId: string, task: CardPriceTask | null | undefined): number | null {
    let reading: { memGB: number; peakMemGB: number } | null = null;
    try { reading = deps.live?.(taskId) ?? null; } catch { reading = null; }
    if (!reading || !Number.isFinite(reading.memGB) || !Number.isFinite(reading.peakMemGB)) return null;
    let boardPeak: number | null = null;
    if (task?.projectId && task.dispatchWeight !== "heavy") {
      try { boardPeak = deps.measured?.(task.projectId) ?? null; } catch { boardPeak = null; }
    }
    const expected = Math.max(
      reading.peakMemGB,
      boardPeak != null && Number.isFinite(boardPeak) && boardPeak > 0 ? boardPeak : priceFor(task?.projectId, task?.dispatchWeight),
    );
    return Math.max(0, expected - reading.memGB);
  }

  return { weightFor, priceFor, reservedMemGB, liveReserveGB };
}
