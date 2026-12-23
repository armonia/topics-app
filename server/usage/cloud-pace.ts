/**
 * THE CLOUD'S SPENDING PACE (card 5837be63): the cloud spends an account's
 * week as fast as cards arrive, so the account runs dry days before its reset.
 *
 * Per account: what is left of the week is spread up to the FIRST reset of
 * another account (when that one renews, the pool has fresh quota again), and
 * the rate it actually burns over the last hours is compared with that. The
 * brake is per account: one over its pace is skipped and the work goes to the
 * first under it, in the rotation's order. The cloud waits only when every open
 * account is over. A card of high priority passes anyway.
 */
import { latestReadings } from "./quota-readings";
import { accountsFromHistory, MAX_READING_AGE_MS } from "./account-weeks";
import { readHistory, usageHistoryFile, type QuotaHistorySample } from "./person-usage";

const HOUR_MS = 3_600_000;
/** How far back the burn rate is measured. */
export const PACE_WINDOW_HOURS = 3;
/** A rate over the allowed one by less than this many points an hour is noise (a 1% step in a short window). */
const PACE_SLACK = 0.25;
/** A weekly reading older than this does not make its account a candidate. */
export const STALE_READING_HOURS = 2;
/** A card at or above this priority passes the pace gate (0 lowest .. 4 urgent). */
export const PACE_BYPASS_PRIORITY = 3;

export interface AccountPace {
  account: string;
  usedPct: number;
  /** Points an hour burnt over the window; 0 when the history is too short to say. */
  ratePerHour: number;
  /** Points an hour that make what is left last to the pace horizon. */
  allowedPerHour: number;
  resetsAtMs: number | null;
  /** The instant the left quota must last until (first reset of another account, else its own). */
  horizonMs: number | null;
  over: boolean;
}

export interface CloudPace {
  accounts: AccountPace[];
  /** The measured accounts a new session may land on, in the rotation's order. */
  candidates: AccountPace[];
  /** Open accounts burning faster than their pace: the launch skips them. */
  overAccounts: string[];
  /** The first candidate under its pace (else the first), or null when none is known. */
  lead: AccountPace | null;
  /** True when every candidate burns faster than its pace. */
  over: boolean;
}

function seriesRate(samples: QuotaHistorySample[], key: string, nowMs: number): number {
  const from = nowMs / 1000 - PACE_WINDOW_HOURS * 3600;
  const points = samples
    .filter((s) => s.t >= from && Number.isFinite(s.s?.[key]))
    .sort((a, b) => a.t - b.t)
    .map((s) => ({ t: s.t, v: s.s![key]! }));
  if (points.length < 2) return 0;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const hours = (last.t - first.t) / 3600;
  // Under 30 minutes of series: a rate from it would be a guess.
  if (hours < 0.5 || last.v < first.v) return 0;
  return (last.v - first.v) / hours;
}

/**
 * The accounts the cloud will try, first choice first (the rotation's order). The gate reads the pace of the
 * accounts a new session really lands on, not the one with the most quota left. Unset or empty: most quota left.
 */
let accountOrder: () => string[] = () => [];
// The rotation speaks in switcher names (`auto-N`), the readings are keyed by the account's label.
let accountName: (rotationName: string) => string = (n) => n;
export function setCloudPaceAccountOrder(order: () => string[], nameOf: (rotationName: string) => string = (n) => n): void {
  accountOrder = () => order().map(nameOf);
  accountName = nameOf;
  cached = null;
}

/** Drop the kept read: the rotation changed (an account refused), so the gate must look again. */
export function resetCloudPaceCache(): void {
  cached = null;
}

export function cloudPace(samples: QuotaHistorySample[], nowMs: number, order: string[] = []): CloudPace {
  const weeks = accountsFromHistory(samples, nowMs);
  const readings = latestReadings(samples).filter((r) => r.provider === "claude" && r.week && nowMs - r.week.t * 1000 <= MAX_READING_AGE_MS); // same filter as accountsFromHistory: rows and weeks line up by index
  const rows: AccountPace[] = readings.map((r, i) => {
    const week = weeks[i]!;
    const others = weeks.filter((_, j) => j !== i && weeks[j]!.resetsAtMs !== null && weeks[j]!.resetsAtMs! > nowMs);
    const nextOther = others.length ? Math.min(...others.map((o) => o.resetsAtMs!)) : null;
    const horizon = week.resetsAtMs === null ? nextOther : nextOther === null ? week.resetsAtMs : Math.min(week.resetsAtMs, nextOther);
    const left = Math.max(0, 100 - week.usedPct);
    const hours = horizon === null ? null : Math.max(1, (horizon - nowMs) / HOUR_MS);
    const allowed = hours === null ? Number.POSITIVE_INFINITY : left / hours;
    const rate = seriesRate(samples, `claude|${r.account}|7d`, nowMs);
    return {
      account: r.account, usedPct: week.usedPct, ratePerHour: Math.round(rate * 10) / 10,
      allowedPerHour: Number.isFinite(allowed) ? Math.round(allowed * 10) / 10 : 0,
      resetsAtMs: week.resetsAtMs, horizonMs: horizon,
      over: hours !== null && rate > allowed + PACE_SLACK,
    };
  });
  // A reading nobody refreshed lately is an account the sampler no longer follows: it must not lead.
  const fresh = new Set(readings.filter((r) => r.week!.t >= nowMs / 1000 - STALE_READING_HOURS * 3600).map((r) => r.account));
  const open = rows.filter((r) => r.usedPct < 100 && fresh.has(r.account));
  const ordered = order.flatMap((name) => open.filter((r) => r.account === name));
  const candidates = ordered.length ? ordered : [...open].sort((a, b) => a.usedPct - b.usedPct).slice(0, 1);
  const lead = candidates.find((r) => !r.over) ?? candidates[0] ?? null;
  return { accounts: rows, candidates, overAccounts: open.filter((r) => r.over).map((r) => r.account), lead, over: lead?.over ?? false };
}

/** Whether a card of this priority passes the gate while the cloud is over pace. */
export function paceBypass(priority: number | null | undefined): boolean {
  return (priority ?? 2) >= PACE_BYPASS_PRIORITY;
}

/** The line a card carries while it waits, in the words of the person. */
export function paceWaitReason(p: CloudPace): string {
  if (!p.lead) return "";
  const each = p.candidates.map((a) => `${a.account} brucia ${a.ratePerHour} punti all'ora, ne può spendere ${a.allowedPerHour} per arrivare al rinnovo`); // allow-italian: text a person reads
  return `Il cloud è sopra il ritmo: ${each.join("; ")}. La card aspetta.`; // allow-italian: text a person reads
}

/**
 * The accounts a new session of this card may try, out of the rotation's names and in its order: those over
 * their pace are skipped. A card the brake lets through anyway keeps them, after the others.
 */
export function cloudPaceAccounts(names: string[], priority: number | null | undefined, isClient = false, pace: CloudPace | null = currentCloudPace()): string[] {
  const over = new Set(pace?.overAccounts ?? []);
  const under = names.filter((n) => !over.has(accountName(n)));
  return isClient || paceBypass(priority) ? [...under, ...names.filter((n) => !under.includes(n))] : under;
}

/** Cloud pace from the history file; null when unreadable (the gate fails open). */
export function readCloudPace(nowMs: number = Date.now(), file: string = usageHistoryFile()): CloudPace | null {
  try {
    const samples = readHistory(file);
    return samples ? cloudPace(samples, nowMs, accountOrder()) : null;
  } catch { return null; }
}

let cached: { at: number; pace: CloudPace | null } | null = null;
/** The same read, kept for a minute: the dispatcher asks once per card per tick. */
export function currentCloudPace(nowMs: number = Date.now()): CloudPace | null {
  if (cached && nowMs - cached.at < 60_000) return cached.pace;
  cached = { at: nowMs, pace: readCloudPace(nowMs) };
  return cached.pace;
}

/** The reason a card of this priority waits on the cloud right now, or null when it may go. */
export function cloudPaceHoldReason(priority: number | null | undefined, nowMs: number = Date.now(), isClient = false): string | null {
  // A client's card passes like an urgent one: the hub marks the project, the priority says nothing.
  if (isClient || paceBypass(priority)) return null;
  const p = currentCloudPace(nowMs);
  return p?.over ? paceWaitReason(p) : null;
}
