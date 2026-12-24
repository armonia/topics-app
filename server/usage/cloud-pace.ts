/**
 * THE CLOUD'S SPENDING PACE (card 5837be63): the cloud spends an account's
 * week as fast as cards arrive, so the account runs dry days before its reset.
 *
 * Per account: what is left of the week is spread up to the FIRST reset of
 * another account (when that one renews, the pool has fresh quota again), and
 * the rate it actually burns over the last hours is compared with that.
 *
 * WHICH ACCOUNT takes a session is decided at every launch, over all of them
 * (`chooseCloudSeats`): the one with the most weekly quota per hour left to its
 * own renewal, divided by the sessions already alive on it, so several accounts
 * work together in proportion to their room. The brake is the same function over
 * the same accounts (repository refusals included): the cloud waits only when no
 * account may take a session. One whose pace cannot be judged comes after the
 * judged ones.
 */
import { latestReadings } from "./quota-readings";
import { accountsFromHistory, MAX_READING_AGE_MS } from "./account-weeks";
import { readHistory, usageHistoryFile, type QuotaHistorySample } from "./person-usage";
import { ACCOUNT_QUOTA_THRESHOLD, type CloudAccountRow } from "../providers/claude-cloud/accounts";
import { deviceTimeZone } from "../lib/device-time-zone";

const HOUR_MS = 3_600_000;
/** How far back the burn rate is measured. */
export const PACE_WINDOW_HOURS = 3;
/** A rate over the allowed one by less than this many points an hour is noise (a 1% step in a short window). */
const PACE_SLACK = 0.25;
/** A weekly reading older than this does not make its account a candidate. */
export const STALE_READING_HOURS = 2;
/** A card at or above this priority passes the pace gate (0 lowest .. 4 urgent). */
export const PACE_BYPASS_PRIORITY = 3;
/** A session younger than this barely shows in the burn rate: it is added on top of it. */
export const YOUNG_SESSION_MS = 30 * 60_000;
/** An account that reports no weekly reset has its whole window ahead. */
const WEEK_HOURS = 168;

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
  /** When an over account is back under pace at the latest, if it burns nothing more; null when not over. */
  reopensAtMs: number | null;
  /** Points burnt over the window and since when, to judge the pace again against another renewal. */
  burn: { points: number; fromMs: number; hours: number } | null;
}

export interface CloudPace {
  accounts: AccountPace[];
  /** Accounts with quota left and a reading fresh enough to judge. */
  open: AccountPace[];
  /** Without a rotation (one login): the account with most quota left, or null when none is known. */
  lead: AccountPace | null;
  /** True when that lead account burns faster than its pace. */
  over: boolean;
}

/** Points burnt over the window and since when; null when the history is too short to say. */
function windowBurn(samples: QuotaHistorySample[], key: string, nowMs: number): { points: number; fromMs: number; hours: number } | null {
  const from = nowMs / 1000 - PACE_WINDOW_HOURS * 3600;
  const series = samples
    .filter((s) => s.t >= from && Number.isFinite(s.s?.[key]))
    .sort((a, b) => a.t - b.t)
    .map((s) => ({ t: s.t, v: s.s![key]! }));
  if (series.length < 2) return null;
  const first = series[0]!;
  const last = series[series.length - 1]!;
  const hours = (last.t - first.t) / 3600;
  // Under 30 minutes of series: a rate from it would be a guess.
  if (hours < 0.5 || last.v < first.v) return null;
  return { points: last.v - first.v, fromMs: first.t * 1000, hours };
}

/** One account against its own renewal and the first renewal of another: the horizon, and whether it burns past it. */
function judgePace(usedPct: number, burn: AccountPace["burn"], resetsAtMs: number | null, otherResets: number[], nowMs: number) {
  const upcoming = otherResets.filter((r) => r > nowMs);
  const nextOther = upcoming.length ? Math.min(...upcoming) : null;
  const horizon = resetsAtMs === null ? nextOther : nextOther === null ? resetsAtMs : Math.min(resetsAtMs, nextOther);
  const left = Math.max(0, 100 - usedPct);
  const hours = horizon === null ? null : Math.max(1, (horizon - nowMs) / HOUR_MS);
  const allowed = hours === null ? Number.POSITIVE_INFINITY : left / hours;
  const rate = burn ? burn.points / burn.hours : 0;
  const over = hours !== null && rate > allowed + PACE_SLACK;
  return {
    ratePerHour: Math.round(rate * 10) / 10,
    allowedPerHour: Number.isFinite(allowed) ? Math.round(allowed * 10) / 10 : 0,
    resetsAtMs, horizonMs: horizon, over,
    // With no further burn the average since the window's first reading falls to the allowed one; past the window it is zero.
    reopensAtMs: over && burn ? Math.min(nowMs + PACE_WINDOW_HOURS * HOUR_MS, burn.fromMs + (burn.points / (allowed + PACE_SLACK)) * HOUR_MS) : null,
  };
}

export function cloudPace(samples: QuotaHistorySample[], nowMs: number): CloudPace {
  const weeks = accountsFromHistory(samples, nowMs);
  const readings = latestReadings(samples).filter((r) => r.provider === "claude" && r.week && nowMs - r.week.t * 1000 <= MAX_READING_AGE_MS); // same filter as accountsFromHistory: rows and weeks line up by index
  const rows: AccountPace[] = readings.map((r, i) => {
    const week = weeks[i]!;
    const others = weeks.flatMap((w, j) => (j !== i && w.resetsAtMs !== null ? [w.resetsAtMs] : []));
    const burn = windowBurn(samples, `claude|${r.account}|7d`, nowMs);
    return { account: r.account, usedPct: week.usedPct, burn, ...judgePace(week.usedPct, burn, week.resetsAtMs, others, nowMs) };
  });
  // A reading nobody refreshed lately is an account the sampler no longer follows: it must not lead.
  const fresh = new Set(readings.filter((r) => r.week!.t >= nowMs / 1000 - STALE_READING_HOURS * 3600).map((r) => r.account));
  const open = rows.filter((r) => r.usedPct < 100 && fresh.has(r.account));
  const lead = [...open].sort((a, b) => a.usedPct - b.usedPct)[0] ?? null;
  return { accounts: rows, open, lead, over: lead?.over ?? false };
}

/** One account of the rotation, as the choice sees it. */
export interface CloudSeat {
  /** The rotation's name of the account. */
  name: string;
  /** The key its history readings carry. */
  account: string;
  /** Why it cannot open a session at all (spent window, refused, not linked), and until when. */
  blocked: { why: string; untilMs: number | null; repo?: boolean; unpaid?: boolean } | null;
  /** Sessions alive on it, launches in flight included; `young` are those the burn rate cannot show yet. */
  live: number;
  young: number;
  /** Weekly percent and reset read with the account's own token just now; null = unread. */
  sevenDay: number | null;
  weekResetsAtMs: number | null;
}

export interface CloudChoice {
  /** Accounts that may take a session now, most room first. */
  open: string[];
  /** Accounts with a working login that the pace holds, most room first: only a bypassing card gets them. */
  over: string[];
  /** Every account that may not take a session, with why and when it may again. */
  held: { account: string; why: string; reopensAtMs: number | null }[];
}

/**
 * The seats out of the rotation's rows: `loadOf` counts the sessions alive on an account, `refusedUntil`
 * says until when it does not reach the repository of the card being decided.
 */
export function cloudSeats(
  rows: CloudAccountRow[],
  loadOf: (name: string) => { live: number; young: number },
  refusedUntil: (name: string) => number | null = () => null,
): CloudSeat[] {
  const repoBlock = (name: string) => {
    const untilMs = refusedUntil(name);
    return untilMs === null ? null : { why: "l'app GitHub non raggiunge il repository", untilMs, repo: true }; // allow-italian: text a person reads
  };
  return rows.map((r) => ({
    name: r.account,
    account: r.label ?? r.account,
    blocked: r.state === "ok" ? repoBlock(r.account) : r.state === "billing" ? { why: "abbonamento non pagato o disdetto", untilMs: null, unpaid: true } : { // allow-italian: text a person reads
      why: r.state === "github" ? "GitHub non collegato" // allow-italian: text a person reads
        : r.state === "refused" ? "avvio rifiutato" // allow-italian: text a person reads
          : (r.fiveHour ?? 0) >= ACCOUNT_QUOTA_THRESHOLD ? "quota di 5 ore esaurita" // allow-italian: text a person reads
            : (r.sevenDay ?? 0) >= ACCOUNT_QUOTA_THRESHOLD ? "quota settimanale esaurita" : "limite di uso raggiunto", // allow-italian: text a person reads
      untilMs: r.until,
    },
    ...loadOf(r.account),
    sevenDay: r.sevenDay,
    weekResetsAtMs: r.weekResetsAtMs,
  }));
}

/**
 * The open rows, judged again with the renewals the accounts' own tokens just read: the history rarely
 * carries them, and one deduced from a past drop can be days off.
 */
function rowsWithReadResets(pace: CloudPace | null, seats: CloudSeat[], nowMs: number): Map<string, AccountPace> {
  const resets = new Map<string, number>();
  for (const a of pace?.accounts ?? []) if (a.resetsAtMs !== null) resets.set(a.account, a.resetsAtMs);
  for (const s of seats) if (s.weekResetsAtMs !== null && s.weekResetsAtMs > nowMs) resets.set(s.account, s.weekResetsAtMs);
  // An unpaid account renews nothing: its date must not shorten the others' horizon and open the brake.
  for (const s of seats) if (s.blocked?.unpaid) resets.delete(s.account);
  return new Map((pace?.open ?? []).map((a) => {
    const others = [...resets].filter(([account]) => account !== a.account).map(([, at]) => at);
    return [a.account, { ...a, ...judgePace(a.usedPct, a.burn, resets.get(a.account) ?? null, others, nowMs) }];
  }));
}

/**
 * Who takes the next session. Room = weekly points left per hour to the account's own renewal, over the
 * sessions already alive on it plus one (ties keep the rotation's order, i.e. its priority). An account
 * over its pace takes none; one whose young sessions would push it over takes none either. An account
 * whose pace cannot be judged (history stopped, or never sampled) is usable, after the judged ones: first
 * those whose usage was just read, last those nobody can read.
 */
export function chooseCloudSeats(pace: CloudPace | null, seats: CloudSeat[], nowMs: number): CloudChoice {
  const rows = rowsWithReadResets(pace, seats, nowMs);
  // What one session burns in an hour: the cheapest observed, so the projection holds only what clearly will not fit.
  const costs = seats.flatMap((s) => {
    const rate = rows.get(s.account)?.ratePerHour ?? 0;
    const old = s.live - s.young;
    return old > 0 && rate > 0 ? [rate / old] : [];
  });
  const cost = costs.length ? Math.min(...costs) : null;
  const usable = seats.filter((s) => !s.blocked).map((seat) => {
    const row = rows.get(seat.account);
    // 2 = the pace is judged, 1 = only the usage is known, 0 = nothing is.
    const known = row ? 2 : seat.sevenDay !== null ? 1 : 0;
    const used = Math.max(row?.usedPct ?? 0, seat.sevenDay ?? 0);
    const reset = seat.weekResetsAtMs ?? row?.resetsAtMs;
    const hours = reset && reset > nowMs ? Math.max(1, (reset - nowMs) / HOUR_MS) : WEEK_HOURS;
    const room = known ? Math.max(0, 100 - used) / hours / (1 + seat.live) : 0;
    let why: string | null = null;
    let reopensAtMs: number | null = null;
    if (row?.over) {
      why = `sopra il ritmo (brucia ${row.ratePerHour} punti all'ora, ne può spendere ${row.allowedPerHour})`; // allow-italian: text a person reads
      reopensAtMs = row.reopensAtMs;
    } else if (row && row.horizonMs !== null && cost !== null && seat.young > 0 && row.ratePerHour + (seat.young + 1) * cost > row.allowedPerHour + PACE_SLACK) {
      why = `al limite del ritmo con ${seat.young} sessioni appena partite`; // allow-italian: text a person reads
      reopensAtMs = nowMs + YOUNG_SESSION_MS;
    }
    return { seat, known, room, why, reopensAtMs };
  }).sort((a, b) => b.known - a.known || b.room - a.room);
  const shut = usable.filter((u) => u.why !== null);
  return {
    open: usable.filter((u) => u.why === null).map((u) => u.seat.name),
    over: shut.map((u) => u.seat.name),
    held: [
      ...shut.map((u) => ({ account: u.seat.account, why: u.why!, reopensAtMs: u.reopensAtMs })),
      ...seats.filter((s) => s.blocked).map((s) => ({ account: s.account, why: s.blocked!.why, reopensAtMs: s.blocked!.unpaid ? null : s.blocked!.untilMs ?? s.weekResetsAtMs })),
    ],
  };
}

/** The accounts a launch of this card may try, best first; a card the brake lets through also gets the held ones, last. */
export function cloudLaunchAccounts(pace: CloudPace | null, seats: CloudSeat[], priority: number | null | undefined, isClient = false, nowMs: number = Date.now()): string[] {
  const c = chooseCloudSeats(pace, seats, nowMs);
  return isClient || paceBypass(priority) ? [...c.open, ...c.over] : c.open;
}

const clockLabel = (ms: number): string =>
  new Date(ms).toLocaleString("it-IT", { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: deviceTimeZone() });

/** Why the cloud takes no normal card now, or null when some account may. */
export function cloudHoldReason(pace: CloudPace | null, seats: CloudSeat[], nowMs: number): string | null {
  // One login, no rotation: that account's pace alone.
  if (seats.length === 0) return pace?.over ? paceWaitReason(pace) : null;
  // Every account refuses this repository: waiting fixes nothing, the launch answers that and the card goes elsewhere.
  const usable = seats.filter((s) => !s.blocked?.unpaid);
  if (usable.length > 0 && usable.every((s) => s.blocked?.repo)) return null;
  const c = chooseCloudSeats(pace, seats, nowMs);
  if (c.open.length > 0) return null;
  const times = c.held.flatMap((h) => (h.reopensAtMs && h.reopensAtMs > nowMs ? [h.reopensAtMs] : []));
  const next = times.length ? ` Il primo si riapre entro ${clockLabel(Math.min(...times))}.` : ""; // allow-italian: text a person reads
  return `Il cloud aspetta, nessun account può partire adesso. ${c.held.map((h) => `${h.account}: ${h.why}`).join("; ")}.${next}`; // allow-italian: text a person reads
}

/** Whether a card of this priority passes the gate while the cloud is over pace. */
export function paceBypass(priority: number | null | undefined): boolean {
  return (priority ?? 2) >= PACE_BYPASS_PRIORITY;
}

/** The line a card carries while the one login's account is over pace, in the words of the person. */
export function paceWaitReason(p: CloudPace): string {
  const l = p.lead;
  if (!l) return "";
  return `Il cloud è sopra il ritmo: ${l.account} brucia ${l.ratePerHour} punti all'ora, ne può spendere ${l.allowedPerHour} per arrivare al rinnovo. La card aspetta.`; // allow-italian: text a person reads
}

/** Cloud pace from the history file; null when unreadable (the gate fails open). */
export function readCloudPace(nowMs: number = Date.now(), file: string = usageHistoryFile()): CloudPace | null {
  try {
    const samples = readHistory(file);
    return samples ? cloudPace(samples, nowMs) : null;
  } catch { return null; }
}

let cached: { at: number; pace: CloudPace | null } | null = null;
/** The same read, kept for a minute: the dispatcher asks once per card per tick. */
export function currentCloudPace(nowMs: number = Date.now()): CloudPace | null {
  if (cached && nowMs - cached.at < 60_000) return cached.pace;
  cached = { at: nowMs, pace: readCloudPace(nowMs) };
  return cached.pace;
}

let seatsNow: (slug: string | null) => CloudSeat[] = () => [];
const seatsCached = new Map<string | null, { at: number; seats: CloudSeat[] }>();
/** The rotation's accounts as they stand for a repository, for the brake; unset or empty = one login. */
export function setCloudPaceSeats(seats: (slug: string | null) => CloudSeat[]): void {
  seatsNow = seats;
  resetCloudPaceCache();
}

/** Drop the kept reads: an account was refused or a session started, so the brake must look again. */
export function resetCloudPaceCache(): void {
  cached = null;
  seatsCached.clear();
}

/** The reason a card of this priority waits on the cloud right now, or null when it may go. */
export function cloudPaceHoldReason(priority: number | null | undefined, nowMs: number = Date.now(), isClient = false, slug: string | null = null): string | null {
  // A client's card passes like an urgent one: the hub marks the project, the priority says nothing.
  if (isClient || paceBypass(priority)) return null;
  // Seats read files and the run registry: kept a couple of seconds, a round asks for every card.
  let kept = seatsCached.get(slug);
  if (!kept || nowMs - kept.at >= 2_000) seatsCached.set(slug, kept = { at: nowMs, seats: seatsNow(slug) });
  return cloudHoldReason(currentCloudPace(nowMs), kept.seats, nowMs);
}
