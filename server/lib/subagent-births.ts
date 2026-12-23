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
import { countLocalChildrenBornSince } from "./subagent-store";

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

/** What this machine says about one more local child. */
export interface ChildRoom {
  admit: boolean;
  reason: string;
  /** No usable memory reading: the door falls back to the per-parent cap. */
  memoryUnknown?: boolean;
  needGB?: number;
  freeGB?: number;
}

/** Live children per parent when the memory cannot be measured. Never no brake at all. */
export const MAX_CHILDREN_PER_PARENT_UNMEASURED = 5;

/** The memory gate of a local child: why not, or null after taking its reservation. */
export function admitLocalChild(db: Parameters<typeof countLocalChildrenBornSince>[0], parentKey: string, liveHere: number, room: ChildRoom | null): string | null {
  if (!room || room.memoryUnknown) {
    // Plus the admitted ones with no row yet: in a burst the rows are written after the gate answers.
    const written = countLocalChildrenBornSince(db, parentKey, new Date(Date.now() - MEM_WINDOW_MS).toISOString());
    const live = liveHere + Math.max(0, countChildBirths(parentKey) - written);
    if (live >= MAX_CHILDREN_PER_PARENT_UNMEASURED) {
      return `no memory for another sub-agent can be promised: this machine's memory cannot be measured right now, so each parent is held to ${MAX_CHILDREN_PER_PARENT_UNMEASURED} (${live} live or starting for this parent). Retry in ${secondsToNextRelease()} s, or when one of yours has finished.`;
    }
  }
  if (room && !room.admit) {
    const short = room.needGB != null && room.freeGB != null && room.needGB > room.freeGB
      ? `short by ${(room.needGB - room.freeGB).toFixed(1)} GB: needs ${room.needGB.toFixed(1)} GB, has ${room.freeGB.toFixed(1)} GB; `
      : "";
    return `no memory for another sub-agent right now (${short}${room.reason}; ${liveHere} live for this parent). Retry in ${secondsToNextRelease()} s, when the oldest reservation expires, or when running work has freed memory.`;
  }
  noteChildBirth(parentKey);
  return null;
}

/** @internal Test seam. */
export function _resetChildBirths(): void {
  births = [];
}
