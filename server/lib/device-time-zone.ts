/**
 * The time zone every time of day shown to the user is written in.
 *
 * Topics is for anyone, and the person it serves can cross a border with the
 * laptop that runs it. So the zone is never a constant: it is the user's own
 * setting when they chose one, and otherwise whatever the DEVICE says right now.
 *
 * "Right now" is the point. The server is a long-lived process, and the zone
 * that V8, JavaScriptCore and Bun resolve for `Intl` and for `Date#getHours` is
 * cached at the first use: after the system zone changes it keeps answering
 * with the old one for days. So this function re-reads the sources on EVERY
 * call and callers pass its result as an explicit `timeZone`, never rely on the
 * implicit one.
 *
 * Order: the user's setting (`app_settings.time_zone`, NULL = device) → `$TZ`
 * → the target of the `/etc/localtime` link → the runtime's own guess → UTC.
 * Each candidate must be a name the runtime knows, or the next one is tried.
 */
import { readlinkSync } from "node:fs";
import { getAppSettings } from "../services/app-settings";

/** True when the runtime's ICU data knows the name (case-insensitive spellings
 *  such as "europe/rome" are accepted by `Intl`; callers wanting the canonical
 *  spelling use `normalizeTimeZone`). */
export function isValidTimeZone(name: unknown): name is string {
  if (typeof name !== "string" || name.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name.trim() });
    return true;
  } catch {
    return false;
  }
}

/** The canonical spelling of a valid zone name, or `null` when it is not one. */
export function normalizeTimeZone(name: string): string | null {
  if (!isValidTimeZone(name)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name.trim() }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** `$TZ` may carry a leading colon (POSIX `:Europe/Rome`). */
function fromEnv(): string | null {
  const raw = process.env.TZ?.trim().replace(/^:/, "");
  return raw && isValidTimeZone(raw) ? raw : null;
}

/** The zone the OS says it is in, read from the `/etc/localtime` link. */
function fromSystemLink(): string | null {
  try {
    const target = readlinkSync("/etc/localtime");
    const at = target.lastIndexOf("zoneinfo/");
    if (at < 0) return null;
    const name = target.slice(at + "zoneinfo/".length);
    return isValidTimeZone(name) ? name : null;
  } catch {
    return null;
  }
}

function fromRuntime(): string | null {
  try {
    const name = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimeZone(name) ? name : null;
  } catch {
    return null;
  }
}

/** The device's own zone, ignoring the user's setting. Re-read on every call. */
export function systemTimeZone(): string {
  return fromEnv() ?? fromSystemLink() ?? fromRuntime() ?? "UTC";
}

/** The zone to write times of day in for the user: their setting, else the device's. */
export function deviceTimeZone(): string {
  const chosen = getAppSettings().timeZone;
  if (chosen && isValidTimeZone(chosen)) return chosen.trim();
  return systemTimeZone();
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** The wall clock of an instant in a zone (default: the user's), as numbers. */
export function zonedParts(ms: number, timeZone: string = deviceTimeZone()): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
}

/** `04:36`: the clock a person reads, in the user's zone. */
export function clockHM(ms: number, timeZone?: string): string {
  const { hour, minute } = zonedParts(ms, timeZone);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** `2026-11-28`: the user's calendar day of an instant. */
export function dayOf(ms: number, timeZone?: string): string {
  const { year, month, day } = zonedParts(ms, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** How far the wall clock of `timeZone` is ahead of UTC at an instant, in ms (minute resolution). */
function offsetMs(ms: number, timeZone: string): number {
  const minute = Math.floor(ms / 60_000) * 60_000;
  const p = zonedParts(minute, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - minute;
}

/**
 * The instant at which the wall clock of `timeZone` reads `year-month-day hour:minute`.
 *
 * It replaces `Date#setHours`, which works in the zone the process cached at
 * birth. A time that happens twice (clocks go back) gives the first of the two;
 * one that does not exist (clocks go forward) is pushed ahead by the length of the gap,
 * as `Date` does.
 * `month` is 1-12 and `day` may overflow (day 0 = last day of the previous month).
 */
export function zonedWallToMs(
  wall: { year: number; month: number; day: number; hour?: number; minute?: number },
  timeZone: string = deviceTimeZone(),
): number {
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour ?? 0, wall.minute ?? 0);
  // Around a transition the offset before and after it both give a candidate: keep the ones that read right.
  const DAY = 86_400_000;
  const candidates = [...new Set([-DAY, 0, DAY].map((d) => asUtc - offsetMs(asUtc + d, timeZone)))];
  const real = candidates.filter((c) => c + offsetMs(c, timeZone) === asUtc);
  return real.length > 0 ? Math.min(...real) : Math.max(...candidates);
}

/** The start of the user's calendar day that contains `ms`, `daysBack` days earlier. */
export function startOfDayMs(ms: number, daysBack = 0, timeZone: string = deviceTimeZone()): number {
  const { year, month, day } = zonedParts(ms, timeZone);
  return zonedWallToMs({ year, month, day: day - daysBack }, timeZone);
}

/**
 * The first instant strictly after `after` at which the wall clock of the zone
 * reads `minutesOfDay` (0-1439): «until 10:00» counted from a start.
 */
export function nextWallClockAfter(after: number, minutesOfDay: number, timeZone: string = deviceTimeZone()): number {
  const { year, month, day } = zonedParts(after, timeZone);
  const at = (dayOffset: number) =>
    zonedWallToMs({ year, month, day: day + dayOffset, hour: Math.floor(minutesOfDay / 60), minute: minutesOfDay % 60 }, timeZone);
  const today = at(0);
  return today > after ? today : at(1);
}
