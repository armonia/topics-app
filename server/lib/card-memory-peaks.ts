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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { dirname } from "node:path";
import type { CardLiveWeight } from "../../shared/card-live-weight";
import { getDescendantPids } from "./process-tree";
import { procFootprintKB } from "./fleet-usage";
import { cardUsage } from "./card-resource-sampler";

/** How many cards the median runs over: enough that one pathological delivery
 *  is outvoted, few enough that a change in the kind of work shows up in a day. */
export const CARD_PEAKS_KEPT = 9;

/** A measurement older than this no longer describes the cards being admitted. */
export const CARD_PEAK_MAX_AGE_MS = 72 * 60 * 60_000;

/** A reading dated further ahead than this is a clock error, not a measurement. */
export const CARD_PEAK_FUTURE_SLACK_MS = 5 * 60_000;

/** No card can hold more than the machine has: a larger figure is garbage. */
const maxPeakGB = (): number => totalmem() / 1e9;

interface PeakEntry { taskId: string; gb: number; at: number }
const peaks: PeakEntry[] = [];
let storePath: string | null = null;

function persist(): void {
  if (!storePath) return;
  try {
    mkdirSync(dirname(storePath), { recursive: true });
    // Write beside the target and rename: a crash mid-write never leaves a torn file.
    const tmp = `${storePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(peaks));
    renameSync(tmp, storePath);
  } catch { /* best effort: the gate falls back to the list, never throws */ }
}

/**
 * Keep the peaks in a file so a restart does not send the gate back to the
 * list. Called once at boot; tests never call it, so they never touch the disk.
 */
export function loadCardPeaksFile(path: string): void {
  storePath = path;
  try {
    const rows = JSON.parse(readFileSync(path, "utf8")) as PeakEntry[];
    const clean = rows.filter((r) => r && typeof r.taskId === "string" && Number.isFinite(r.gb) && r.gb > 0 && r.gb <= maxPeakGB() && Number.isFinite(r.at) && r.at <= Date.now() + CARD_PEAK_FUTURE_SLACK_MS);
    peaks.splice(0, peaks.length, ...clean.slice(-CARD_PEAKS_KEPT));
  } catch { /* no file yet, or unreadable: start empty */ }
}

/** Record the peak of one COMPLETED check round of `taskId`, replacing that card's older one. */
export function recordCardMemPeak(taskId: string, gb: number, at: number = Date.now()): void {
  if (!taskId || !Number.isFinite(gb) || gb <= 0 || gb > maxPeakGB()) return;
  const i = peaks.findIndex((p) => p.taskId === taskId);
  if (i >= 0) peaks.splice(i, 1);
  peaks.push({ taskId, gb, at });
  if (peaks.length > CARD_PEAKS_KEPT) peaks.splice(0, peaks.length - CARD_PEAKS_KEPT);
  persist();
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
/** Highest reading of the round IN FLIGHT. Dropped when the tree ends: a round that was cut leaves nothing, only a completed one is recorded (`recordCardMemPeak`). */
const observedPeaks = new Map<string, number>();

/** The footprint of the card's check tree right now (a reading, not a peak). */
export function recordCardLiveTree(taskId: string, gb: number | null): void {
  if (!taskId) return;
  if (gb == null || !Number.isFinite(gb) || gb <= 0) {
    liveTrees.delete(taskId);
    observedPeaks.delete(taskId);
    return;
  }
  liveTrees.set(taskId, gb);
  observedPeaks.set(taskId, Math.max(observedPeaks.get(taskId) ?? 0, gb));
}

/** Highest footprint of this card: the round in flight or its last completed round, or null when never measured. */
export function cardObservedPeakGB(taskId: string): number | null {
  const live = observedPeaks.get(taskId) ?? 0;
  const done = peaks.find((p) => p.taskId === taskId)?.gb ?? 0;
  const top = Math.max(live, done);
  return top > 0 ? top : null;
}

/** The measured per-card peaks of COMPLETED rounds younger than `CARD_PEAK_MAX_AGE_MS`, oldest first. */
export function measuredCardPeaksGB(now: number = Date.now()): number[] {
  return peaks.filter((p) => now - p.at <= CARD_PEAK_MAX_AGE_MS && p.at - now <= CARD_PEAK_FUTURE_SLACK_MS && p.gb <= maxPeakGB()).map((p) => p.gb);
}

/** What the card's own process tree holds now in GB, or null while none is measured. */
export function cardLiveTreeGB(taskId: string): number | null {
  return liveTrees.get(taskId) ?? null;
}

/** The live weight of every card with a measured tree, for the board. */
export function cardWeightsSnapshot(): CardLiveWeight[] {
  return [...liveTrees].map(([taskId, gb]) => ({
    taskId,
    memMB: Math.round(gb * 1000),
    peakMB: Math.round((observedPeaks.get(taskId) ?? gb) * 1000),
    ...(cardUsage(taskId) ?? {}),
  }));
}

/** @internal Test seam: every case starts from an empty ledger. */
export function _resetCardMemPeaks(): void {
  peaks.length = 0;
  liveTrees.clear();
  observedPeaks.clear();
  storePath = null;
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
