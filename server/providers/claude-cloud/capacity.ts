import type { CloudAccountRow } from "../../../scripts/lib/auth/accounts";

// What the tray reads about the «Cloud Claude» node: sessions alive, GB in use (every session is
// a 16 GB VM), free seats, total GB, the plan quota left and the reason the node is off.

/** RAM of one cloud session VM, from the vendor documentation. */
export const CLOUD_SESSION_GB = 16;

export interface CloudCapacity {
  liveSessions: number;
  gbInUse: number;
  /** Seats the node offers (see `cloudSeatCount`); null while neither measured nor chosen. */
  slots: number | null;
  freeSlots: number | null;
  gbTotal: number | null;
  /** Fraction of the plan quota left (0..1); null when nothing reads it. */
  quotaLeft: number | null;
  /** Why the node is off; null when it is on. */
  offReason: string | null;
  /** Why the seats last changed (measured, lowered by a quota refusal); null before any change. */
  slotsReason: string | null;
  /** One line per vdm account (priority order): live sessions, quota, state; null = single login. */
  accounts: CloudAccountRow[] | null;
  /** Per account: week used, burn rate, allowed pace and renewal (`usage/cloud-pace.ts`); empty when unread. */
  pace: CloudAccountPace[];
}

export interface CloudAccountPace {
  account: string;
  usedPct: number;
  ratePerHour: number;
  allowedPerHour: number;
  resetsAtMs: number | null;
  over: boolean;
}

export interface CloudCapacityInput {
  liveSessions: number;
  slots: number | null;
  quotaLeft?: number | null;
  /** First cause found: setting off, no login that can open sessions, weekly wall. */
  offReason?: string | null;
  /** The measured seats, when there are any. */
  measuredSlots?: number | null;
  slotsReason?: string | null;
  accounts?: CloudAccountRow[] | null;
  pace?: CloudAccountPace[];
}

/**
 * Seats of the cloud row. The row's number is written only by a person (NULL until
 * then), so it is always a limit: the lower of it and the measured seats. With no
 * limit, every measured seat; 0 stays a drain.
 */
export function cloudSeatCount(measured: number | null | undefined, chosen: number | null | undefined): number | null {
  if (measured == null) return chosen ?? null;
  return chosen == null ? measured : Math.min(measured, chosen);
}

export function cloudCapacity(i: CloudCapacityInput): CloudCapacity {
  const live = Math.max(0, i.liveSessions);
  const seats = cloudSeatCount(i.measuredSlots, i.slots);
  return {
    liveSessions: live,
    gbInUse: live * CLOUD_SESSION_GB,
    slots: seats,
    freeSlots: seats === null ? null : Math.max(0, seats - live),
    gbTotal: seats === null ? null : seats * CLOUD_SESSION_GB,
    quotaLeft: i.quotaLeft ?? null,
    offReason: i.offReason ?? null,
    slotsReason: i.slotsReason ?? null,
    accounts: i.accounts ?? null,
    pace: i.pace ?? [],
  };
}

/** Registered at boot by whoever owns the node client; read by the machines route. */
let reader: (() => Omit<CloudCapacityInput, "slots">) | null = null;
export function setCloudCapacityReader(fn: (() => Omit<CloudCapacityInput, "slots">) | null): void { reader = fn; }
/** `slots` is the limit a person set on the node row, which the reader does not know. */
export function readCloudCapacity(slots: number | null): CloudCapacity | null {
  try { return reader ? cloudCapacity({ ...reader(), slots }) : null; } catch { return null; }
}

/**
 * Why the cloud row is off, for the tray and the log. Enabled at boot is not enough: the
 * environment probe can refuse every beat (expired dedicated logins, 10/12/2026), and then the
 * row sat offline with no reason anywhere. Dedicated folders also switch the account rotation
 * off, so the reason says it when switcher accounts exist that the rotation would have used.
 */
export function cloudOffReason(i: {
  enabled: boolean;
  switchedOff: boolean;
  configDirs: number;
  env: { ok: boolean; reason: string } | null;
  switcherAccounts: number;
}): string | null {
  if (!i.enabled) {
    if (i.switchedOff) return "switched off by setting";
    return i.configDirs > 0 ? "no dedicated login can open cloud sessions" : "no cloud login on this machine";
  }
  if (!i.env || i.env.ok) return null;
  const hint = i.configDirs > 0 && i.switcherAccounts > 0
    ? ` (TOPICS_CLAUDE_CLOUD_CONFIG_DIRS is set: the rotation over ${i.switcherAccounts} switcher accounts is off)`
    : "";
  return `${i.env.reason || "no active cloud environment"}${hint}`;
}
