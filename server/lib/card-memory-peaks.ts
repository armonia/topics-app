/**
 * WHAT ONE CARD REALLY COSTS IN MEMORY, measured where the cost is.
 *
 * The admission gate prices one more agent at the median of the recent ones
 * (`estimatedAgentMemCost` in `shared/machine-budget.ts`). The samples used to
 * be the footprint of each live SESSION in the fleet probe, and that list
 * cannot see a card: on the native runtime the agent is an array of messages
 * inside the server, and its bash tool and its pre-review checks are children
 * of the server root, never of a session. Read live on 14/09/2026: three PTY
 * terminals of the person, median 1.28 GB, clamped to the floor, while two
 * `test:unit:shards` runs of 11 GB each hung off the server pid.
 *
 * So the price list is fed from the one place a card's memory is attributable
 * by construction: the process tree of its own pre-review checks, whose root
 * pid the check runner already holds. Each round keeps its PEAK (the checks run
 * one after the other, so the peak of the round is the peak of its heaviest
 * gate), and one number is kept per card: a card that delivers twice replaces
 * its own sample instead of voting twice.
 *
 * In memory and not in the DB, deliberately: a reload empties it, and an empty
 * list prices at the floor, which is the conservative answer. A table would
 * need a migration applied to the live DB for a number that is stale within a
 * day anyway.
 */
import { getDescendantPids } from "./process-tree";
import { procFootprintKB } from "./fleet-usage";

/** How many cards the median runs over: enough that one pathological delivery
 *  is outvoted, few enough that a change in the kind of work shows up in a day. */
export const CARD_PEAKS_KEPT = 9;

const peaks: { taskId: string; gb: number }[] = [];

/** Record the peak of one check round of `taskId`, replacing that card's older one. */
export function recordCardMemPeak(taskId: string, gb: number): void {
  if (!taskId || !Number.isFinite(gb) || gb <= 0) return;
  const i = peaks.findIndex((p) => p.taskId === taskId);
  if (i >= 0) peaks.splice(i, 1);
  peaks.push({ taskId, gb });
  if (peaks.length > CARD_PEAKS_KEPT) peaks.splice(0, peaks.length - CARD_PEAKS_KEPT);
}

/** The recent per-card peaks, in GB, oldest first: the gate's memory price list. */
export function recentCardMemPeaksGB(): number[] {
  return peaks.map((p) => p.gb);
}

/** The check peak of one card in GB, or null when none of its rounds is still kept. */
export function cardMemPeakGB(taskId: string): number | null {
  return peaks.find((p) => p.taskId === taskId)?.gb ?? null;
}

const liveTrees = new Map<string, number>();
/** Highest live reading per card (kept after the tree is gone, bounded like `peaks`). */
const observedPeaks = new Map<string, number>();

/** The footprint of the card's check tree right now (a reading, not a peak). */
export function recordCardLiveTree(taskId: string, gb: number | null): void {
  if (!taskId) return;
  if (gb == null || !Number.isFinite(gb) || gb <= 0) liveTrees.delete(taskId);
  else {
    liveTrees.set(taskId, gb);
    // Re-insert so the Map iterates oldest-first and the cap drops the oldest card.
    const prev = observedPeaks.get(taskId) ?? 0;
    observedPeaks.delete(taskId);
    observedPeaks.set(taskId, Math.max(prev, gb));
    while (observedPeaks.size > CARD_PEAKS_KEPT * 4) observedPeaks.delete(observedPeaks.keys().next().value as string);
  }
}

/** Highest footprint ever read on this card's own tree, or null when never measured. */
export function cardObservedPeakGB(taskId: string): number | null {
  return observedPeaks.get(taskId) ?? null;
}

/** The measured per-card peaks (live tree or check round, the higher), oldest first. */
export function measuredCardPeaksGB(): number[] {
  const byCard = new Map<string, number>(observedPeaks);
  for (const p of peaks) byCard.set(p.taskId, Math.max(byCard.get(p.taskId) ?? 0, p.gb));
  return [...byCard.values()];
}

/** What the card's own process tree holds now in GB, or null while none is measured. */
export function cardLiveTreeGB(taskId: string): number | null {
  return liveTrees.get(taskId) ?? null;
}

/** The live weight of every card with a measured tree, for the board. */
export function cardWeightsSnapshot(): { taskId: string; memMB: number; peakMB: number }[] {
  return [...liveTrees].map(([taskId, gb]) => ({
    taskId,
    memMB: Math.round(gb * 1000),
    peakMB: Math.round((observedPeaks.get(taskId) ?? gb) * 1000),
  }));
}

/** @internal Test seam: every case starts from an empty ledger. */
export function _resetCardMemPeaks(): void {
  peaks.length = 0;
  liveTrees.clear();
  observedPeaks.clear();
}

/**
 * The footprint of `pid` and all its descendants right now, in KB, or `null`
 * when the platform cannot say (no `proc_pid_rusage`, or every pid already
 * gone). The process table is the shared two-second snapshot, not a fresh
 * `ps`: a grandchild born inside that window is missed by one sample, which a
 * sampler that runs every few seconds over minutes of work can afford.
 */
export async function treeFootprintKB(pid: number): Promise<number | null> {
  const pids = await getDescendantPids(pid);
  let total = 0;
  let measured = false;
  for (const p of pids) {
    const kb = procFootprintKB(p);
    if (kb != null) { total += kb; measured = true; }
  }
  return measured ? total : null;
}
