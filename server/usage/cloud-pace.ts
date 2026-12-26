/**
 * THE CLOUD'S SPENDING PACE (card 5837be63): the cloud spends an account's
 * week as fast as cards arrive, so the account runs dry days before its reset.
 *
 * THE PACE IS OF THE ACCOUNTS TOGETHER (`poolShares`): the highest steady burn that
 * never empties their total before the renewals to come, spending first what
 * expires first. Each account gets a share of it, and the rate it actually burns
 * over the last hours is compared with that share. The same total, over what one
 * session burns, is how many sessions the cloud takes now (`CloudSessionLimit`);
 * quota the current burn would leave unused raises that number.
 *
 * WHICH ACCOUNT takes a session is decided at every launch, over all of them
 * (`chooseCloudSeats`): the one with the most weekly quota per hour left to its
 * own renewal, divided by the sessions already alive on it, so several accounts
 * work together in proportion to their room. The brake is the same function over
 * the same accounts (repository refusals included): the cloud waits only when no
 * account may take a session. One whose pace cannot be judged comes after the
 * judged ones.
 *
 * PLANS DIFFER IN SIZE (`planWeight`): the pool adds up points of a 20x week, so a
 * percent of a smaller plan counts for less. Each account is still judged in its own percent.
 */
import { latestReadings } from "./quota-readings";
import { accountsFromHistory, MAX_READING_AGE_MS } from "./account-weeks";
import { readHistory, usageHistoryFile, type QuotaHistorySample } from "./person-usage";
import { ACCOUNT_QUOTA_THRESHOLD, type CloudAccountRow } from "../providers/claude-cloud/accounts";
import { deviceTimeZone } from "../lib/device-time-zone";
import { rememberedSessionCost, rememberSessionCost, type EndedSession } from "./cloud-pace-memory";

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
/** Weekly points an hour one session is priced at before any was ever measured: within the observed 0.35-0.74. */
const PRUDENT_SESSION_COST = 0.5;
/**
 * A measure outside these bounds says more about who else spends the account (or about sessions that
 * ended inside the window) than about one session.
 */
const SESSION_COST_BOUNDS = [0.25, 3] as const;

/** The plan the pool's points are counted in: one percent of a 20x week. */
const REFERENCE_PLAN_MULTIPLE = 20;

/**
 * What one percent of an account's week is worth in the pool, from its profile's `rateLimitTier`
 * (`..._5x` = 0.25). A tier that names no multiple is unknown and weighs 1.
 */
export function planWeight(tier: string | null | undefined): number {
  const multiple = Number(/_(\d+)x$/i.exec(tier ?? "")?.[1]);
  return multiple > 0 ? multiple / REFERENCE_PLAN_MULTIPLE : 1;
}

export interface AccountPace {
  account: string;
  usedPct: number;
  /** Points an hour burnt over the window; 0 when the history is too short to say. */
  ratePerHour: number;
  /** This account's share, in points an hour, of what the accounts together may burn. */
  allowedPerHour: number;
  resetsAtMs: number | null;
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

/** One account of the pool, as the pace counts it. */
interface PoolAccount {
  account: string;
  usedPct: number;
  resetsAtMs: number | null;
  /** Its plan's size (`planWeight`). */
  weight: number;
  /** It may take a session now; otherwise its quota still counts as supply to come. */
  canSpend: boolean;
}

/**
 * Burns `rate` points an hour from now to the last first renewal, always from the quota that expires
 * first; each renewal brings a fresh week. Returns what was drawn from each account before it renews,
 * or null when the total runs out on the way.
 */
function drain(week: { left: number; full: number; endsAt: number }[], rate: number): number[] | null {
  const buckets = week.map((w, i) => ({ ...w, of: i }));
  const drawn = week.map(() => 0);
  let t = 0;
  for (const next of [...buckets].sort((a, b) => a.endsAt - b.endsAt)) {
    let need = rate * (next.endsAt - t);
    for (const b of [...buckets].sort((x, y) => x.endsAt - y.endsAt)) {
      const take = Math.min(need, b.left);
      b.left -= take;
      need -= take;
      if (b.of >= 0) drawn[b.of]! += take;
    }
    if (need > 1e-9) return null;
    t = next.endsAt;
    Object.assign(buckets[next.of]!, { left: next.full, endsAt: t + WEEK_HOURS, of: -1 });
  }
  return drawn;
}

/**
 * What each account may burn now, in pool points an hour. The total is the highest steady rate `drain`
 * sustains, handed out to who expires first; on top of it, what would be lost at an account's renewal
 * is free to use before it.
 */
function poolShares(pool: PoolAccount[], nowMs: number): Map<string, number> {
  const week = pool.map((a) => ({
    left: Math.max(0, 100 - a.usedPct) * a.weight,
    full: 100 * a.weight,
    endsAt: a.resetsAtMs !== null && a.resetsAtMs > nowMs ? Math.max(1, (a.resetsAtMs - nowMs) / HOUR_MS) : WEEK_HOURS,
  }));
  let rate = 0;
  let tooMuch = week.reduce((sum, w) => sum + w.full, 1);
  for (let i = 0; i < 50; i++) {
    const mid = (rate + tooMuch) / 2;
    if (drain(week, mid)) rate = mid; else tooMuch = mid;
  }
  const drawn = drain(week, rate) ?? week.map(() => 0);
  const caps = week.map((w) => w.left / w.endsAt);
  const shares = new Map(pool.map((a, i) => [a.account, caps[i]!]));
  // The part of the rate no quota of today covers: it rests on a renewal to come.
  let unbacked = Math.max(0, rate - caps.reduce((sum, c) => sum + c, 0));
  let budget = rate;
  const spenders = pool.map((_, i) => i).filter((i) => pool[i]!.canSpend).sort((a, b) => week[a]!.endsAt - week[b]!.endsAt);
  for (const i of spenders) {
    const base = Math.min(budget, caps[i]!);
    budget -= base;
    const wasted = Math.max(0, week[i]!.left - drawn[i]!);
    shares.set(pool[i]!.account, Math.min(caps[i]!, base + wasted / week[i]!.endsAt) + unbacked);
    unbacked = 0;
  }
  return shares;
}

/** One account's burn against its share. */
function judgePace(burn: AccountPace["burn"], resetsAtMs: number | null, allowed: number, nowMs: number) {
  const rate = burn ? burn.points / burn.hours : 0;
  const over = rate > allowed + PACE_SLACK;
  return {
    ratePerHour: Math.round(rate * 10) / 10,
    allowedPerHour: Math.round(allowed * 10) / 10,
    resetsAtMs, over,
    // With no further burn the average since the window's first reading falls to the allowed one; past the window it is zero.
    reopensAtMs: over && burn ? Math.min(nowMs + PACE_WINDOW_HOURS * HOUR_MS, burn.fromMs + (burn.points / (allowed + PACE_SLACK)) * HOUR_MS) : null,
  };
}

export function cloudPace(samples: QuotaHistorySample[], nowMs: number, tierOf: (account: string) => string | null = () => null): CloudPace {
  const weeks = accountsFromHistory(samples, nowMs);
  const readings = latestReadings(samples).filter((r) => r.provider === "claude" && r.week && nowMs - r.week.t * 1000 <= MAX_READING_AGE_MS); // same filter as accountsFromHistory: rows and weeks line up by index
  // A reading nobody refreshed lately is an account the sampler no longer follows: it must not lead.
  const fresh = new Set(readings.filter((r) => r.week!.t >= nowMs / 1000 - STALE_READING_HOURS * 3600).map((r) => r.account));
  const weights = readings.map((r) => planWeight(tierOf(r.account)));
  const shares = poolShares(readings.map((r, i) => ({ account: r.account, ...weeks[i]!, weight: weights[i]!, canSpend: fresh.has(r.account) && weeks[i]!.usedPct < 100 })), nowMs);
  const rows: AccountPace[] = readings.map((r, i) => {
    const week = weeks[i]!;
    const burn = windowBurn(samples, `claude|${r.account}|7d`, nowMs);
    return { account: r.account, usedPct: week.usedPct, burn, ...judgePace(burn, week.resetsAtMs, shares.get(r.account)! / weights[i]!, nowMs) };
  });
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
  /** The plan tier its profile names; unset or null = unknown. */
  tier?: string | null;
  /** Why it cannot open a session at all (spent window, refused, not linked), and until when. */
  blocked: { why: string; untilMs: number | null; repo?: boolean; unpaid?: boolean; unlinked?: boolean } | null;
  /** Sessions alive on it, launches in flight included; `young` are those the burn rate cannot show yet. */
  live: number;
  young: number;
  /** Sessions of it that ended lately: their burn is the cloud's, not the Mac's. */
  ended?: EndedSession[];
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
  /** How many sessions the accounts together hold now; null when no account's quota is known. */
  limit: CloudSessionLimit | null;
}

/** The sessions the cloud accepts now, as the pace of all the accounts sets them. */
export interface CloudSessionLimit {
  sessions: number;
  /** Sessions alive now, launches in flight included. */
  live: number;
  /** Why that number, in words a person reads. */
  reason: string;
}

/**
 * The seats out of the rotation's rows: `loadOf` counts the sessions alive on an account, `refusedUntil`
 * says until when it does not reach the repository of the card being decided.
 */
export function cloudSeats(
  rows: CloudAccountRow[],
  loadOf: (name: string) => { live: number; young: number; ended?: EndedSession[] },
  refusedUntil: (name: string) => number | null = () => null,
): CloudSeat[] {
  const repoBlock = (name: string) => {
    const untilMs = refusedUntil(name);
    return untilMs === null ? null : { why: "l'app GitHub non raggiunge il repository", untilMs, repo: true }; // allow-italian: text a person reads
  };
  return rows.map((r) => ({
    name: r.account,
    account: r.label ?? r.account,
    tier: r.tier ?? null,
    blocked: r.state === "ok" ? repoBlock(r.account) : r.state === "billing" ? { why: "abbonamento non pagato o disdetto", untilMs: null, unpaid: true } : { // allow-italian: text a person reads
      ...(r.state === "github" ? { unlinked: true } : {}),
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
 * The open rows, judged again over the rotation's accounts, with what their own tokens just read: the
 * history rarely carries the renewals, and one deduced from a past drop can be days off. `shares` also
 * covers the accounts the history never sampled.
 */
function rowsWithReadResets(pace: CloudPace | null, seats: CloudSeat[], nowMs: number): { rows: Map<string, AccountPace>; shares: Map<string, number>; pool: PoolAccount[] } {
  const history = new Map((pace?.accounts ?? []).map((a) => [a.account, a]));
  // An account that cannot open a session at all (unpaid, not linked) is no supply and renews nothing for the cloud.
  const pool: PoolAccount[] = seats.filter((s) => !s.blocked?.unpaid && !s.blocked?.unlinked).flatMap((s) => {
    const past = history.get(s.account);
    if (!past && s.sevenDay === null) return [];
    const usedPct = Math.max(past?.usedPct ?? 0, s.sevenDay ?? 0);
    const resetsAtMs = s.weekResetsAtMs !== null && s.weekResetsAtMs > nowMs ? s.weekResetsAtMs : past?.resetsAtMs ?? null;
    return [{ account: s.account, usedPct, resetsAtMs, weight: planWeight(s.tier), canSpend: !s.blocked && usedPct < 100 }];
  });
  const shares = poolShares(pool, nowMs);
  const inPool = new Map(pool.map((a) => [a.account, a]));
  const rows = new Map((pace?.open ?? []).flatMap((a) => {
    const now = inPool.get(a.account);
    return now ? [[a.account, { ...a, ...judgePace(a.burn, now.resetsAtMs, shares.get(a.account)! / now.weight, nowMs) }] as const] : [];
  }));
  return { rows, shares, pool };
}

/** An account's burn in pool points an hour, not rounded: a session's third of a point would lose a tenth. */
function poolBurn(rows: Map<string, AccountPace>, s: CloudSeat): number {
  const burn = rows.get(s.account)?.burn;
  return burn ? (burn.points / burn.hours) * planWeight(s.tier) : 0;
}

/** Sessions of an account over its burn window: the old live ones whole, the ended ones for the part they ran. */
function sessionsInBurn(rows: Map<string, AccountPace>, s: CloudSeat): { old: number; ended: number } {
  const burn = rows.get(s.account)?.burn;
  const toMs = burn ? burn.fromMs + burn.hours * HOUR_MS : 0;
  const ran = burn ? (s.ended ?? []).reduce((sum, e) => sum + Math.max(0, Math.min(e.endedAt, toMs) - Math.max(e.startedAt, burn.fromMs)), 0) : 0;
  return { old: s.live - s.young, ended: burn ? ran / (burn.hours * HOUR_MS) : 0 };
}

/**
 * What one cloud session burns in an hour, in pool points: the cheapest account observed. An account the
 * Mac and people also spend shows their burn too, so its average overprices a session. With no session
 * old enough to measure it, the last measure stands (`cloud-pace-memory.ts`); null = never measured.
 */
function sessionCost(rows: Map<string, AccountPace>, seats: CloudSeat[]): { cost: number; measured: boolean } | null {
  const costs = seats.flatMap((s) => {
    const rate = poolBurn(rows, s);
    const { old, ended } = sessionsInBurn(rows, s);
    return old > 0 && rate > 0 ? [rate / (old + ended)] : [];
  });
  if (!costs.length) {
    const kept = rememberedSessionCost();
    return kept === null ? null : { cost: kept, measured: false };
  }
  const cost = Math.min(SESSION_COST_BOUNDS[1], Math.max(SESSION_COST_BOUNDS[0], Math.min(...costs)));
  rememberSessionCost(cost);
  return { cost, measured: true };
}

/**
 * The sessions the accounts' pace holds together: what they may all burn (a full 5-hour window included,
 * its sessions are still alive), less what the Mac and people burn (each account's rate beyond its own
 * cloud sessions), over what one session burns. When the burn now running would leave quota unused, the
 * old sessions plus what the unused pace pays for, if that is more. At least one while there is
 * something to spend: the per-account pace stops it in time.
 */
function sessionLimit(rows: Map<string, AccountPace>, pool: PoolAccount[], seats: CloudSeat[], nowMs: number): CloudSessionLimit | null {
  if (!pool.some((a) => a.canSpend)) return null;
  const total = [...poolShares(pool.map((a) => ({ ...a, canSpend: true })), nowMs).values()].reduce((sum, share) => sum + share, 0);
  const known = sessionCost(rows, seats);
  const cost = known?.cost ?? PRUDENT_SESSION_COST;
  const inPool = new Set(pool.map((a) => a.account));
  const pooled = seats.filter((s) => inPool.has(s.account));
  let others = 0;
  let running = 0;
  let old = 0;
  // A burn nobody sampled is not an unused one.
  let blind = !pooled.some((s) => rows.get(s.account)?.burn);
  for (const s of pooled) {
    const n = sessionsInBurn(rows, s);
    old += n.old;
    if (n.old > 0 && !rows.get(s.account)?.burn) blind = true;
    others += Math.max(0, poolBurn(rows, s) - (n.old + n.ended) * cost);
    running += Math.max(0, poolBurn(rows, s) - n.ended * cost);
  }
  const fit = (points: number) => Math.floor(points / cost + 1e-6);
  const held = total > 0 ? Math.max(1, fit(total - others)) : 0;
  const unused = blind || running >= total ? 0 : old + fit(total - running);
  const sessions = total > 0 ? Math.max(held, unused) : 0;
  const round = (n: number) => Math.round(n * 10) / 10;
  const spentElsewhere = round(others) > 0 ? `, ${round(others)} li spendono già il Mac e le persone` : ""; // allow-italian: text a person reads
  const source = !known ? "valore prudente" : known.measured ? "misurati" : "ultimo misurato"; // allow-italian: text a person reads
  const raised = sessions > held ? `, alzato per usare la quota che al ritmo di ora (${round(running)} punti all'ora) andrebbe persa` : ""; // allow-italian: text a person reads
  const reason = `il ritmo regge ${sessions} sessioni: ${round(total)} punti all'ora su tutti gli account${spentElsewhere}, ${Math.round(cost * 100) / 100} a sessione (${source})${raised}`; // allow-italian: text a person reads
  return { sessions, live: seats.reduce((sum, s) => sum + s.live, 0), reason };
}

/** The cloud row's seats and their reason, once the pace has had its say over the measured ones. */
export function pacedSlots(measured: number | null, measuredReason: string | null, limit: CloudSessionLimit | null): { slots: number | null; reason: string | null } {
  if (!limit || (measured !== null && measured < limit.sessions)) return { slots: measured, reason: measuredReason };
  return { slots: limit.sessions, reason: limit.reason };
}

/** Whether the accounts' pace takes no further session. */
const isFull = (limit: CloudSessionLimit | null): boolean => limit !== null && limit.live >= limit.sessions;

/**
 * Who takes the next session. Room = the account's share of the pool's pace (so who expires first goes
 * first), over the sessions already alive on it plus one; then weekly points left per hour to its own
 * renewal, then the rotation's order, i.e. its priority. An account
 * over its pace takes none; one whose young sessions would push it over takes none either. An account
 * whose pace cannot be judged (history stopped, or never sampled) is usable, after the judged ones: first
 * those whose usage was just read, last those nobody can read.
 */
export function chooseCloudSeats(pace: CloudPace | null, seats: CloudSeat[], nowMs: number): CloudChoice {
  const { rows, shares, pool } = rowsWithReadResets(pace, seats, nowMs);
  // The cheapest observed, so the projection holds only what clearly will not fit.
  const cost = sessionCost(rows, seats)?.cost ?? null;
  const usable = seats.filter((s) => !s.blocked).map((seat) => {
    const row = rows.get(seat.account);
    // 2 = the pace is judged, 1 = only the usage is known, 0 = nothing is.
    const known = row ? 2 : seat.sevenDay !== null ? 1 : 0;
    const used = Math.max(row?.usedPct ?? 0, seat.sevenDay ?? 0);
    const reset = seat.weekResetsAtMs ?? row?.resetsAtMs;
    const hours = reset && reset > nowMs ? Math.max(1, (reset - nowMs) / HOUR_MS) : WEEK_HOURS;
    const room = known ? (Math.max(0, 100 - used) * planWeight(seat.tier)) / hours / (1 + seat.live) : 0;
    const share = known ? (shares.get(seat.account) ?? 0) / (1 + seat.live) : 0;
    let why: string | null = null;
    let reopensAtMs: number | null = null;
    if (row?.over) {
      why = `sopra il ritmo (brucia ${row.ratePerHour} punti all'ora, ne può spendere ${row.allowedPerHour})`; // allow-italian: text a person reads
      reopensAtMs = row.reopensAtMs;
    } else if (row && cost !== null && seat.young > 0 && row.ratePerHour + ((seat.young + 1) * cost) / planWeight(seat.tier) > row.allowedPerHour + PACE_SLACK) {
      why = `al limite del ritmo con ${seat.young} sessioni appena partite`; // allow-italian: text a person reads
      reopensAtMs = nowMs + YOUNG_SESSION_MS;
    }
    return { seat, known, share, room, why, reopensAtMs };
  }).sort((a, b) => b.known - a.known || (Math.abs(b.share - a.share) > 1e-6 ? b.share - a.share : b.room - a.room));
  const shut = usable.filter((u) => u.why !== null);
  return {
    open: usable.filter((u) => u.why === null).map((u) => u.seat.name),
    over: shut.map((u) => u.seat.name),
    limit: sessionLimit(rows, pool, seats, nowMs),
    held: [
      ...shut.map((u) => ({ account: u.seat.account, why: u.why!, reopensAtMs: u.reopensAtMs })),
      ...seats.filter((s) => s.blocked).map((s) => ({ account: s.account, why: s.blocked!.why, reopensAtMs: s.blocked!.unpaid ? null : s.blocked!.untilMs ?? s.weekResetsAtMs })),
    ],
  };
}

/** The accounts a launch of this card may try, best first; a card the brake lets through also gets the held ones, last. */
export function cloudLaunchAccounts(pace: CloudPace | null, seats: CloudSeat[], priority: number | null | undefined, isClient = false, nowMs: number = Date.now()): string[] {
  const c = chooseCloudSeats(pace, seats, nowMs);
  if (isClient || paceBypass(priority)) return [...c.open, ...c.over];
  return isFull(c.limit) ? [] : c.open;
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
  if (c.open.length > 0) {
    return isFull(c.limit) ? `Il cloud aspetta: ${c.limit!.live} sessioni vive, ${c.limit!.reason}.` : null; // allow-italian: text a person reads
  }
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
export function readCloudPace(nowMs: number = Date.now(), file: string = usageHistoryFile(), tierOf?: (account: string) => string | null): CloudPace | null {
  try {
    const samples = readHistory(file);
    return samples ? cloudPace(samples, nowMs, tierOf) : null;
  } catch { return null; }
}

let cached: { at: number; pace: CloudPace | null } | null = null;
/** The same read, kept for a minute: the dispatcher asks once per card per tick. */
export function currentCloudPace(nowMs: number = Date.now()): CloudPace | null {
  if (cached && nowMs - cached.at < 60_000) return cached.pace;
  const tiers = new Map(seatsNow(null).map((s) => [s.account, s.tier ?? null]));
  cached = { at: nowMs, pace: readCloudPace(nowMs, usageHistoryFile(), (account) => tiers.get(account) ?? null) };
  return cached.pace;
}

/** The session limit of the accounts as they stand, for the cloud row; null without a rotation. */
export function currentCloudSessionLimit(nowMs: number = Date.now()): CloudSessionLimit | null {
  const seats = seatsNow(null);
  return seats.length ? chooseCloudSeats(currentCloudPace(nowMs), seats, nowMs).limit : null;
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
