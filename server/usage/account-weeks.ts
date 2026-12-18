/**
 * THE CLAUDE ACCOUNTS' WEEKS, read from the quota history the sampler writes
 * (`history.jsonl`): the latest 7-day % per account and, when the writer knew
 * it, the reset instant. A history without reset instants (another writer) is
 * read for the last genuine drop of the series.
 *
 * An account whose last 7-day reading is older than 24 hours is left out: a
 * stale one would make a ghost account look spendable.
 *
 * Read by the cloud's spending pace (`cloud-pace.ts`). Project limits no longer
 * depend on it: their percentage is of one account's week, a fixed base.
 */
import { QUOTA_RESET_MIN_DROP, type QuotaHistorySample } from "./person-usage";
import { latestReadings } from "./quota-readings";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
/** A 7-day reading older than this is a ghost account: it no longer says what can be spent. */
export const MAX_READING_AGE_MS = DAY_MS;

export interface AccountWeek {
  /** The 7-day quota used so far, 0..100. */
  usedPct: number;
  /** When the week resets, epoch ms; `null` = unknown. */
  resetsAtMs: number | null;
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
