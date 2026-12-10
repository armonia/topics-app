/**
 * THE DAY'S QUOTA (card 7195a878): the points the pool of subscriptions can
 * spend today without running out before the accounts reset.
 *
 * For every account: (90 - used) / days left to its reset, summed over the
 * accounts. The last 10% of each account is never offered to a project: it is
 * the person's own. An account at or above the line contributes nothing, and
 * one whose reset is unknown is left out rather than guessed.
 *
 * THIS IS THE ONE PLACE the number is computed. The limit of a project written
 * as a percentage, the pause gate, the meter and the unblock question all end
 * up here through `server/usage/project-limit.ts`.
 *
 * The inputs come from the quota history the sampler writes (`history.jsonl`):
 * the latest 7-day % per account and, when the writer knew it, the reset
 * instant. A history without reset instants (another writer) is read for the
 * last genuine drop of the series.
 * An account whose last 7-day reading is older than 24 hours is left out (a stale one would inflate every limit): a week after it is the next reset.
 */
import { QUOTA_RESET_MIN_DROP, readHistory, usageHistoryFile, type QuotaHistorySample } from "./person-usage";
import { latestReadings } from "./quota-readings";

/** Share of every account that is never spent by the projects' limits. */
export const OWNER_RESERVE_PCT = 10;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
/** A 7-day reading older than this is a ghost account: it no longer says what can be spent today. */
export const MAX_READING_AGE_MS = DAY_MS;

export interface AccountWeek {
  /** The 7-day quota used so far, 0..100. */
  usedPct: number;
  /** When the week resets, epoch ms; `null` = unknown. */
  resetsAtMs: number | null;
}

/** Points one account can spend today; 0 when it is at or above the line. */
export function accountDayPoints(a: AccountWeek, nowMs: number): number | null {
  if (a.resetsAtMs === null) return null;
  const left = 100 - OWNER_RESERVE_PCT - a.usedPct;
  if (left <= 0) return 0;
  // Never divide by less than a day: the last hours before a reset must not offer more than is left.
  const days = Math.max(1, (a.resetsAtMs - nowMs) / DAY_MS);
  return left / days;
}

/** The pool's quota for today in points, or `null` when no account could be read (the caller fails open). */
export function dayQuotaPoints(accounts: AccountWeek[], nowMs: number): number | null {
  let total = 0;
  let known = 0;
  for (const a of accounts) {
    const p = accountDayPoints(a, nowMs);
    if (p === null) continue;
    total += p;
    known++;
  }
  return known === 0 ? null : Math.round(total * 10) / 10;
}

/** The week reset of a series from its last genuine drop, for histories without reset instants. */
function resetFromLastDrop(samples: QuotaHistorySample[], key: string, nowMs: number): number | null {
  let prev: number | undefined;
  let dropAt: number | null = null;
  for (const l of [...samples].sort((a, b) => a.t - b.t)) {
    const v = l.s?.[key];
    if (v === undefined || !Number.isFinite(v)) continue;
    if (prev !== undefined && prev - v >= QUOTA_RESET_MIN_DROP) dropAt = l.t * 1000;
    prev = v;
  }
  if (dropAt === null) return null;
  let next = dropAt + WEEK_MS;
  while (next <= nowMs) next += WEEK_MS;
  return next;
}

/** The accounts of the quota history, with their weeks. Empty when there is no history. */
export function accountsFromHistory(samples: QuotaHistorySample[], nowMs: number): AccountWeek[] {
  return latestReadings(samples)
    .filter((r) => r.provider === "claude" && r.week && nowMs - r.week.t * 1000 <= MAX_READING_AGE_MS)
    .map((r) => ({
      usedPct: r.week!.pct,
      resetsAtMs: r.week!.resetsAtMs && r.week!.resetsAtMs > nowMs ? r.week!.resetsAtMs : resetFromLastDrop(samples, `claude|${r.account}|7d`, nowMs),
    }));
}

let lastWarnAt = Number.NEGATIVE_INFINITY;
/** @internal Test hook: forget the last warning. */
export function resetDayQuotaWarning(): void { lastWarnAt = Number.NEGATIVE_INFINITY; }
const WARN_EVERY_MS = 3_600_000;

/** Fail open, but say why (at most once an hour): a percentage limit does not brake while the quota cannot be read. */
function unreadable(reason: string, now: number): null {
  if (now - lastWarnAt > WARN_EVERY_MS) {
    lastWarnAt = now;
    console.warn(`[day-quota] day quota unreadable, percentage limits do not brake: ${reason}`);
  }
  return null;
}

/** How many accounts today's quota is made of: the ones read in the last 24 hours with a known reset. `null` when none. */
export function readDayQuotaAccounts(nowMs: number = Date.now(), file: string = usageHistoryFile()): number | null {
  try {
    const samples = readHistory(file);
    if (!samples) return null;
    const n = accountsFromHistory(samples, nowMs).filter((a) => accountDayPoints(a, nowMs) !== null).length;
    return n === 0 ? null : n;
  } catch { return null; }
}

/** Today's quota from the history file; `null` when there is none or nothing in it can be used. Never throws. */
export function readDayQuotaPoints(nowMs: number = Date.now(), file: string = usageHistoryFile()): number | null {
  try {
    const samples = readHistory(file);
    if (!samples) return unreadable("no usage history", nowMs);
    const q = dayQuotaPoints(accountsFromHistory(samples, nowMs), nowMs);
    return q === null ? unreadable("no account with a known reset", nowMs) : q;
  } catch (e) { return unreadable(e instanceof Error ? e.message : String(e), nowMs); }
}
