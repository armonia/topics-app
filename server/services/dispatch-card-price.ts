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
import { AGENT_COST_FLOOR_MEM_GB as AGENT_COST_FLOOR, estimatedAgentMemCost, isCiEvidenceCheck, reservedCost, type ReviewCheck } from "../../shared/board";
import { boardHasNoLocalChecks, reservationForRuntime } from "./dispatch-no-check-exemption";
import { HEAVY_QUEUE_ENV, runsRemotely } from "../lib/remote-check";

/** Fewest completed measurements before the gate leaves the list for the measured price. */
export const MIN_MEASURED_CARDS = 3;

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
 *
 * With the remote queue set (`TOPICS_HEAVY_CHECK_QUEUE`), a heavy check bound
 * for the node is not local either: a worktree board whose checks all leave
 * this machine (CI evidence or the node) is light, like a CI-only board.
 */
export function cardWeightOf(
  board: CardPriceBoard | null | undefined,
  dispatchWeight?: string | null,
  remoteTemplate: string = process.env[HEAVY_QUEUE_ENV] ?? "",
): CardWeight {
  if (!board || dispatchWeight === "heavy") return "standard";
  if (!boardHasNoLocalChecks(board.reviewChecks, remoteTemplate)) return "standard";
  const declaredElsewhere = board.reviewChecks.some((c) => isCiEvidenceCheck(c) || runsRemotely(remoteTemplate, c.cmd));
  return !board.dispatchUseWorktree || declaredElsewhere ? "light" : "standard";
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
   * The card's live weight (`card-live-weight.ts`): what its whole session
   * holds now and the most it held, in GB, or null while it was never read.
   * A measured card reserves only the growth back to its own peak: what it
   * holds now is already out of the kernel's available memory, and the peak
   * is the most it showed it can take again.
   */
  liveGB?(taskId: string): { nowGB: number; peakGB: number; samples: number } | null;
  /**
   * The peak of the card's completed check rounds on THIS machine, in GB. A
   * measured card reserves the larger of its headroom to its peak and this
   * burst; null = no round measured (`unknownBurstGB`, never under the floor).
   */
  burstGB?(taskId: string): number | null;
  /** Highest footprint ever read on THIS card's tree, or null while unmeasured. */
  ownPeakGB?(taskId: string): number | null;
  /** Measured per-card peaks (live trees and check rounds), in GB. */
  measuredPeaks?(): readonly number[];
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

  /**
   * The live-measured price of one more STANDARD card: the 90th percentile of
   * the peaks the cards really reached on this machine (the maximum for a heavy
   * card), never under the agent's own floor. Null under `MIN_MEASURED_CARDS`
   * measurements: one lucky reading must not open the gate, so the list stays
   * until the machine has weighed enough cards. A light card never reads this
   * (its class is priced at the agent alone, `priceFor`).
   */
  function liveCandidateGB(dispatchWeight?: string | null): number | null {
    let list: readonly number[] = [];
    try { list = deps.measuredPeaks?.() ?? []; } catch { /* unmeasured */ }
    const v = list.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    if (v.length < MIN_MEASURED_CARDS) return null;
    const floor = reservationForRuntime(deps.isCliRuntime());
    if (dispatchWeight === "heavy") return Math.max(floor, v[v.length - 1]!);
    const pos = 0.9 * (v.length - 1);
    const lo = Math.floor(pos);
    return Math.max(floor, lo + 1 < v.length ? v[lo]! + (v[lo + 1]! - v[lo]!) * (pos - lo) : v[lo]!);
  }

  /** One more card of that board, in GB. No board in hand means the dearer price. */
  function priceFor(projectId?: string | null, dispatchWeight?: string | null): number {
    if (dispatchWeight !== "heavy" && projectId) {
      let measured: number | null = null;
      try { measured = deps.measured?.(projectId) ?? null; } catch { /* unmeasured: the board's kind decides */ }
      if (measured != null && Number.isFinite(measured) && measured > 0) return measured;
    }
    // A board with a measured weight of its own wins; the machine's 90th
    // percentile only prices the boards nobody measured. A light card never
    // reads it: its class is priced at the agent alone.
    if (weightFor(projectId, dispatchWeight) !== "light") {
      const live = liveCandidateGB(dispatchWeight);
      if (live != null) return live;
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
   * A check that stays here unmeasured: the median of the check peaks this
   * machine recorded (a measure), and only with none recorded the card's price.
   * A board that declares no local check, in a worktree or not, gives the server
   * no check to launch for its card, so those peaks (other boards', or older
   * than the move of the checks to CI) say nothing about it: the agent alone.
   * The dearer price of a card not read yet is `priceFor`'s, and stays.
   */
  function unknownBurstGB(taskId: string): number {
    let task: CardPriceTask | null | undefined = null;
    try { task = deps.taskOf(taskId); } catch { /* an unknown card reads standard */ }
    // A card flagged heavy keeps the full price (an 11 GB shard stays held).
    if (task && task.dispatchWeight !== "heavy") {
      // The board's own measured card weight beats the machine-wide median: a
      // board whose cards peak at 0,7 GB must not be charged the 4 GB floor.
      if (task.projectId) {
        let measured: number | null = null;
        try { measured = deps.measured?.(task.projectId) ?? null; } catch { /* unmeasured */ }
        if (measured != null && Number.isFinite(measured) && measured > 0) return measured;
      }
      const board = safeBoard(task.projectId);
      if (board && boardHasNoLocalChecks(board.reviewChecks)) return reservationForRuntime(deps.isCliRuntime());
    }
    const peaks = safePeaks().filter((g) => Number.isFinite(g) && g > 0).sort((a, b) => a - b);
    // Never under the 4 GB floor: a bare median of a few light rounds would reserve less than main did.
    if (peaks.length > 0) return Math.max(AGENT_COST_FLOOR, peaks[Math.floor(peaks.length / 2)]!);
    return priceFor(task?.projectId, task?.dispatchWeight);
  }

  /**
   * What each local turn in flight reserves, in GB, card by card, for the whole
   * life of the turn (`reservedCost` says why).
   */
  function reservationPerCard(launches: readonly (readonly [taskId: string, at: number])[], now: number): [taskId: string, gb: number][] {
    // Per card: a card whose session was read reserves its headroom to its own
    // peak, no price involved. A card not read yet (the first beat after its
    // start) keeps its price minus what ITS OWN check tree already shows, never
    // below zero and never credited to another card.
    const out: [string, number][] = [];
    for (const [taskId, at] of launches) {
      let live: { nowGB: number; peakGB: number; samples: number } | null = null;
      try { live = deps.liveGB?.(taskId) ?? null; } catch { /* unmeasured: priced below */ }
      // Under MIN_MEASURED_CARDS readings the card keeps its full price, as on main: one reading is not a measure.
      if (live && Number.isFinite(live.nowGB) && Number.isFinite(live.peakGB) && live.peakGB > 0 && live.samples >= MIN_MEASURED_CARDS) {
        // MEASURED: the true sum is already in the kernel's reading; reserve the headroom back to the
        // observed peak, or the burst its local checks are measured to add on top, whichever is larger.
        const valid = (g: number | null | undefined): g is number => g != null && Number.isFinite(g) && g > 0;
        let completed: number | null = null;
        try { completed = deps.burstGB?.(taskId) ?? null; } catch { /* no burst known: priced below */ }
        let inFlight: number | null = null;
        try { inFlight = deps.ownPeakGB?.(taskId) ?? null; } catch { inFlight = null; }
        // The larger of the two: a finished light round must not hide the peak of the round in flight.
        let burst = Math.max(valid(completed) ? completed : 0, valid(inFlight) ? inFlight : 0);
        if (burst <= 0) burst = unknownBurstGB(taskId);
        out.push([taskId, Math.max(0, live.peakGB - live.nowGB, burst)]);
        continue;
      }
      let task: CardPriceTask | null | undefined = null;
      try { task = deps.taskOf(taskId); } catch { /* an unknown card reads standard */ }
      let own: number | null = null;
      try { own = deps.ownPeakGB?.(taskId) ?? null; } catch { /* unmeasured: the candidate price */ }
      // A card already measured is held at ITS OWN peak, not at an average.
      const price = own != null && Number.isFinite(own) && own > 0 ? own : priceFor(task?.projectId, task?.dispatchWeight);
      let observed: number | null = null;
      try { observed = deps.observedGB?.(taskId) ?? null; } catch { /* unmeasured: full price */ }
      const seen = observed != null && Number.isFinite(observed) && observed > 0 ? observed : 0;
      out.push([taskId, reservedCost([at], { coreUnits: 0, memGB: Math.max(0, price - seen) }, now).memGB]);
    }
    return out;
  }

  function reservedMemGB(launches: readonly (readonly [taskId: string, at: number])[], now: number): number {
    return reservationPerCard(launches, now).reduce((sum, [, gb]) => sum + gb, 0);
  }

  return { weightFor, priceFor, reservedMemGB, reservationPerCard };
}
