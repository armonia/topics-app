/**
 * WHERE A CHECK RUNS, AND WHAT IS WAITING FOR A PLACE.
 *
 * Heavy checks (unit shards, e2e, build) must not occupy the machine that the
 * person is using. The rule: a check runs LOCALLY only when its card's measured
 * peak is under the threshold (the p50 of the peaks measured on this machine);
 * a heavy one goes to the remote side (offload, a node, CI) and the card waits
 * for the result without holding a local slot. With no measurement the answer
 * is the safe one: remote when a remote exists, local otherwise (a gate that
 * can never run is worse than a slow one).
 */
import { freezableRuns } from "../services/budget-governor";

export type CheckPlacement = "local" | "remote";

/** Median of the measured peaks in GB, or null with none. */
export function localCheckThresholdGB(peaksGB: readonly number[]): number | null {
  if (!peaksGB.length) return null;
  const v = [...peaksGB].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

export interface PlacementInput {
  /** The card's measured check peak in GB, or null when never measured. */
  cardPeakGB: number | null;
  /** From `localCheckThresholdGB`. */
  thresholdGB: number | null;
  /** Whether offload, a node or CI can take the check now. */
  remoteAvailable: boolean;
}

export function placeCheck(i: PlacementInput): CheckPlacement {
  if (!i.remoteAvailable) return "local";
  if (i.cardPeakGB == null || i.thresholdGB == null) return "remote";
  return i.cardPeakGB <= i.thresholdGB ? "local" : "remote";
}

export interface CheckQueueSnapshot {
  /** Checks waiting for a gate slot right now. */
  waiting: number;
  /** Checks running right now. */
  running: number;
  /** Memory the waiting checks would take when they start, in MB (their card's measured peak). */
  waitingMemMB: number;
}

/** The queue as the board shows it. `peakOf` gives a card's measured peak in GB. */
export function checkQueueSnapshot(peakOf: (taskId: string) => number | null, runs = freezableRuns()): CheckQueueSnapshot {
  let waiting = 0, running = 0, mem = 0;
  for (const r of runs) {
    if (r.queued) {
      waiting += 1;
      mem += (r.taskId ? peakOf(r.taskId) ?? 0 : 0) * 1000;
    } else running += 1;
  }
  return { waiting, running, waitingMemMB: Math.round(mem) };
}

/** Commands that run the unit suite, the e2e suite or a build: the ones worth keeping off the machine in use. */
const HEAVY_CHECK = /\b(test|tests|e2e|build|vitest|playwright)\b/i;
export function isHeavyCheck(cmd: string): boolean {
  return !cmd.startsWith("github-ci:") && HEAVY_CHECK.test(cmd);
}

/**
 * Only the unit runners hand their work to the offload adapter (`shardsArgv`).
 * A build or an e2e command has no remote road: it always runs here, behind
 * the memory gate, so it must never skip the wait.
 */
const OFFLOADABLE_CHECK = /\btest:(touched|unit)\b/;
export function isOffloadableCheck(cmd: string): boolean {
  return OFFLOADABLE_CHECK.test(cmd);
}

/**
 * Where one check of a round runs and what it needs from this machine.
 * `remote`: the command goes through the offload adapter that the test scripts
 * already use (no local memory wait, the card only waits). `local`: heavy but
 * light enough, forced local so the scripts do not send it away.
 */
export function checkRoute(
  cmd: string,
  i: { cardPeakGB: number | null; peaksGB: readonly number[]; env?: Record<string, string | undefined>; which?: (bin: string) => string | null },
): { place: CheckPlacement; env: Record<string, string> } {
  if (!isHeavyCheck(cmd) || !isOffloadableCheck(cmd)) return { place: "local", env: {} };
  const env = i.env ?? process.env;
  const which = i.which ?? Bun.which;
  const remoteAvailable = !env.CI && env.TOPICS_TEST_LOCAL !== "1" && !!which(env.OFFLOAD_BIN || "offload");
  const place = placeCheck({ cardPeakGB: i.cardPeakGB, thresholdGB: localCheckThresholdGB(i.peaksGB), remoteAvailable });
  return { place, env: place === "local" ? { TOPICS_TEST_LOCAL: "1" } : {} };
}
