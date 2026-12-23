/**
 * Sub-agents admitted on this machine in the last two minutes (SUBAGENT-15).
 *
 * The memory reading trails a birth by its whole 120 s window, so a burst reads
 * the same free memory for every child. Each admission is noted here the moment
 * the gate says yes, before any `await`, and the dispatcher keeps one price per
 * entry in the same reserve it keeps for the cards in flight
 * (`MemoryFloorHold.reservedGB`). One list for the whole tree: a grandchild
 * weighs on the machine, not on its parent. In memory only: after a restart the
 * memory window is empty, and the door falls back to the per-parent cap.
 */
import { MEM_WINDOW_MS } from "../services/mem-signal";

let births: { parentKey: string; at: number }[] = [];

function recent(now: number) {
  births = births.filter((b) => now - b.at < MEM_WINDOW_MS);
  return births;
}

export function noteChildBirth(parentKey: string, now = Date.now()): void {
  recent(now).push({ parentKey, at: now });
}

/** All of the machine's, or one parent's. */
export function countChildBirths(parentKey?: string, now = Date.now()): number {
  const list = recent(now);
  return parentKey === undefined ? list.length : list.filter((b) => b.parentKey === parentKey).length;
}

/** Seconds until the oldest reservation expires; a whole window when there is none. */
export function secondsToNextRelease(now = Date.now()): number {
  const oldest = recent(now)[0];
  return Math.max(1, Math.ceil((MEM_WINDOW_MS - (oldest ? now - oldest.at : 0)) / 1000));
}

/** @internal Test seam. */
export function _resetChildBirths(): void {
  births = [];
}
