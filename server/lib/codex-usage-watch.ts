// codex-usage-watch.ts — lets a Codex wall end when the quota sampler says the
// plan has room again.
//
// The Codex hold (`provider-hold.ts`, key "codex") is written from the sentence
// inside the CLI's own error ("try again at ...") and nothing re-read it: on
// 13/12 a wall until 19/12 06:01 was recorded, the week reset on 16/12 (the
// usage hub read 7%, next reset 23/12), and the hold kept every Codex card and
// every fallback onto Codex closed for days on a plan that had room.
//
// The quota sampler writes Codex's own percentages to the usage history
// (`history.jsonl`, keys `codex|<account>|7d` and `codex|<account>|5h`). On the
// recheck tick this module reads them and lifts the hold when every Codex
// reading taken AFTER the hold was set says the plan has room: the week under
// 100% and, when read, the five-hour window under 100% too. A reading from
// before the hold is not evidence: it is how the plan looked before the wall.
// A week that reset since the hold shows up as exactly that, a newer reading
// under 100%, whatever the date the CLI had printed.

import { clearProviderHold, providerHold } from "./provider-hold";
import { readQuotaReadings, type QuotaReading } from "../usage/quota-readings";

const CODEX_KEY = "codex";
const SPENT_PCT = 100;

/**
 * Lift the Codex hold when the usage readings taken since it was set show room.
 * `readings` defaults to the usage history file; null (no hub on this machine)
 * or no fresh Codex reading leaves the hold alone. Returns whether it lifted.
 */
export function releaseCodexHoldIfUsageFreed(
  nowMs: number = Date.now(),
  readings: QuotaReading[] | null = readQuotaReadings(),
): boolean {
  const hold = providerHold(nowMs, CODEX_KEY);
  if (!hold || hold.window === "api-down" || !readings) return false;
  const since = hold.sinceMs ?? nowMs;
  const fresh = (r: { t: number } | null): r is { pct: number; t: number } => !!r && r.t * 1000 > since && r.t * 1000 <= nowMs;
  const codex = readings.filter(r => r.provider === CODEX_KEY && fresh(r.week));
  if (codex.length === 0) return false;
  const roomy = codex.every(r => r.week!.pct < SPENT_PCT && !(fresh(r.fiveH) && r.fiveH.pct >= SPENT_PCT));
  if (!roomy) return false;
  clearProviderHold(CODEX_KEY);
  return true;
}
