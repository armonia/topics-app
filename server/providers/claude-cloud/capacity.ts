// What the tray reads about the «Cloud Claude» node: sessions alive, GB in use (every session is
// a 16 GB VM), free seats, total GB, the plan quota left and the reason the node is off.

/** RAM of one cloud session VM, from the vendor documentation. */
export const CLOUD_SESSION_GB = 16;

export interface CloudCapacity {
  liveSessions: number;
  gbInUse: number;
  /** Seats the node offers (measured per account); null until measured. */
  slots: number | null;
  freeSlots: number | null;
  gbTotal: number | null;
  /** Fraction of the plan quota left (0..1); null when nothing reads it. */
  quotaLeft: number | null;
  /** Why the node is off; null when it is on. */
  offReason: string | null;
}

export interface CloudCapacityInput {
  liveSessions: number;
  slots: number | null;
  quotaLeft?: number | null;
  /** First cause found: setting off, no login that can open sessions, weekly wall. */
  offReason?: string | null;
}

export function cloudCapacity(i: CloudCapacityInput): CloudCapacity {
  const live = Math.max(0, i.liveSessions);
  return {
    liveSessions: live,
    gbInUse: live * CLOUD_SESSION_GB,
    slots: i.slots,
    freeSlots: i.slots === null ? null : Math.max(0, i.slots - live),
    gbTotal: i.slots === null ? null : i.slots * CLOUD_SESSION_GB,
    quotaLeft: i.quotaLeft ?? null,
    offReason: i.offReason ?? null,
  };
}

/** Registered at boot by whoever owns the node client; read by the machines route. */
let reader: (() => Omit<CloudCapacityInput, "slots">) | null = null;
export function setCloudCapacityReader(fn: (() => Omit<CloudCapacityInput, "slots">) | null): void { reader = fn; }
/** `slots` is the node row's own number (measured per account), which the reader does not know. */
export function readCloudCapacity(slots: number | null): CloudCapacity | null {
  try { return reader ? cloudCapacity({ ...reader(), slots }) : null; } catch { return null; }
}
