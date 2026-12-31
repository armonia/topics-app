/**
 * WHEN THE DIGEST GOES OUT. Pure: the boot tick asks every few minutes.
 *
 * The slot is the latest configured hour of today that has already passed. It
 * is due when nothing was sent since that hour began AND there is something to
 * say: anything at all for the first digest of the day, otherwise an item the
 * last digest did not carry (new key, or same key with a changed signature).
 * Never inside quiet hours.
 */
import { isQuietNow, localClock, type QuietHours } from "../../server/schedule/deliver/settings";
import type { DigestState } from "./state";

export interface DueSlot { slot: string }

export function dueNow(
  now: Date,
  tz: string | null,
  hours: readonly number[],
  quietHours: QuietHours | null,
  state: DigestState | null,
  items: ReadonlyArray<{ key: string; signature: string }>,
): DueSlot | null {
  if (!hours.length || !items.length || isQuietNow(quietHours, now)) return null;
  const { minute, day } = localClock(now, tz);
  const hour = [...hours].sort((a, b) => b - a).find((h) => h * 60 <= minute);
  if (hour === undefined) return null;
  const slot = `${day}@${String(hour).padStart(2, "0")}`;
  const sentToday = state ? localClock(new Date(state.at), tz).day === day : false;
  if (!state || !sentToday) return { slot };
  const sentMinute = localClock(new Date(state.at), tz).minute;
  if (sentMinute >= hour * 60) return null;
  const carried = new Set(state.map.map((e) => `${e.key}|${e.signature}`));
  return items.some((i) => !carried.has(`${i.key}|${i.signature}`)) ? { slot } : null;
}
