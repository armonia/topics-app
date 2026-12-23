// usage-limit.ts — the Codex CLI's own words for "the plan's usage limit is
// spent", turned into the second writer of the shared memo
// (`server/lib/provider-hold.ts`) that the native Claude runtime's
// `usage-window.ts` already writes for its own plan.
//
// Codex publishes no usage endpoint the way Claude's OAuth session does: the
// only published end of the wall is the sentence inside the error itself —
//
//   You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage
//   to purchase more credits or try again at Sep 15th, 2026 11:30 PM.
//
// — so this module reads THAT sentence instead of an endpoint. The sentence
// carries no timezone: the CLI prints it in the local time of the machine it
// runs on, which is the machine running this server, so it is read as LOCAL
// time. It used to be read as UTC, and on a machine in Rome a wall printed
// "6:01 AM" ended at 07:01 local, an hour late (provider-hold.json, 13/12).
// The zone is the machine's own (`systemTimeZone`, re-read on every call: the
// process caches its zone at birth), not the user's display setting: what
// matters is the clock the CLI printed in. The fields are put together by
// hand (`zonedWallToMs`), never
// through `Date.parse` on the free-text month name, which is locale-dependent
// (it disagreed with itself between a lone run and the full suite, on the
// SAME string). Misreading the sentence must never manufacture a hold nobody
// asked for: every early return here means "not this wall" or "could not
// read its date", both `null`, never a guessed instant.

import { systemTimeZone, zonedWallToMs } from "../../lib/device-time-zone";

const USAGE_LIMIT_MARKER = /you.ve hit your usage limit/i;
const TRY_AGAIN_AT =
  /try again at\s+([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:,?\s+(\d{1,2}):(\d{2})\s*([AP]M))?/i;

const MONTHS = [
  "jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec",
];

export interface CodexUsageLimit {
  untilMs: number;
  reason: string;
}

/**
 * The reset instant out of a Codex error message, or null when the message is
 * not the usage-limit wall, or its date does not parse into the future.
 */
export function parseCodexUsageLimit(message: string, nowMs: number = Date.now()): CodexUsageLimit | null {
  if (typeof message !== "string" || !USAGE_LIMIT_MARKER.test(message)) return null;
  const match = TRY_AGAIN_AT.exec(message);
  if (!match) return null;
  const [, monthName, day, year, hour12, minute, meridiem] = match;
  const monthIndex = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
  if (monthIndex < 0) return null;
  let hour = 0;
  if (hour12) {
    const h = Number(hour12) % 12;
    hour = meridiem.toUpperCase() === "PM" ? h + 12 : h;
  }
  // Local time: the CLI prints the reset in the clock of the machine it runs on.
  const untilMs = zonedWallToMs(
    { year: Number(year), month: monthIndex + 1, day: Number(day), hour, minute: minute ? Number(minute) : 0 },
    systemTimeZone(),
  );
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  return { untilMs, reason: "Codex plan usage limit reached" };
}
