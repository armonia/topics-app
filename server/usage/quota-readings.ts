/**
 * The latest quota reading per account, straight from the quota history file
 * (`history.jsonl`) the account reader writes. One source: the hub's pacing
 * and this view both end up on the same last sample, so a percentage shown
 * here is the percentage `usage-hub pace` prints (card 7526e05d).
 */
import { statSync } from "node:fs";
import { activeQuotaAccount } from "./active-quota-account";
import { readHistory, usageHistoryFile, type QuotaHistorySample } from "./person-usage";

export interface QuotaReading {
  provider: string;
  account: string;
  /** Last 7-day and 5-hour % and the second (epoch) each was read; null when never read. */
  week: { pct: number; t: number; resetsAtMs?: number } | null;
  fiveH: { pct: number; t: number; resetsAtMs?: number } | null;
}

/** The length of the plan's short window. */
const FIVE_HOUR_MS = 5 * 3_600_000;
/** A five-hour reading this many points below the previous one is a window that reset, not read noise. */
const FIVE_HOUR_RESET_MIN_DROP = 5;

/**
 * Last sample of every `provider|account|7d|5h` key; later lines win, whatever the file order.
 *
 * A five-hour reading ALWAYS carries a reset, and one that does not move while
 * the window lasts: the recorded one when the writer knows it; else the one the
 * same window already had (a sample with no drop before that reset is the same
 * window); else the first reading of the window plus five hours, the latest
 * that window can end. Measured 18/12: a writer that records no reset made every
 * reading "now plus five hours", and the client margin's end slid by two or
 * three minutes at every read (13:10, 13:12, 13:15), a brake with no end.
 */
export function latestReadings(samples: QuotaHistorySample[]): QuotaReading[] {
  const by = new Map<string, QuotaReading>();
  const ordered = samples.map((l, i) => ({ l, i })).sort((a, b) => a.l.t - b.l.t || a.i - b.i).map((x) => x.l);
  for (const l of ordered) {
    for (const [k, v] of Object.entries(l.s ?? {})) {
      const [provider, account, win] = k.split("|");
      if (!provider || !account || !Number.isFinite(v) || (win !== "7d" && win !== "5h")) continue;
      const row = by.get(`${provider}|${account}`) ?? { provider, account, week: null, fiveH: null };
      by.set(`${provider}|${account}`, row);
      const slot = win === "7d" ? "week" : "fiveH";
      const prev = row[slot];
      const raw = l.r?.[k];
      const recorded = typeof raw === "number" && Number.isFinite(raw) ? raw * 1000 : undefined;
      if (slot === "week") {
        row.week = { pct: v, t: l.t, ...(recorded != null ? { resetsAtMs: recorded } : {}) };
        continue;
      }
      const atMs = l.t * 1000;
      const sameWindow = prev?.resetsAtMs != null && prev.resetsAtMs > atMs && !(v < prev.pct - FIVE_HOUR_RESET_MIN_DROP);
      const resetsAtMs = recorded ?? (sameWindow ? prev!.resetsAtMs! : atMs + FIVE_HOUR_MS);
      row.fiveH = { pct: v, t: l.t, resetsAtMs };
    }
  }
  return [...by.values()];
}

/** Null when the history file is missing (no hub on this machine): the caller falls back to the proxy. */
export function readQuotaReadings(file = usageHistoryFile()): QuotaReading[] | null {
  const samples = readHistory(file);
  return samples ? latestReadings(samples) : null;
}

/** A five-hour reading older than this is not the window in force: the sampler writes every five minutes. */
export const FIVE_HOUR_READING_MAX_AGE_MS = 15 * 60_000;

let cached: { key: string; readings: QuotaReading[] | null } | null = null;

/** Readings of the history file, re-parsed only when the file changed (the dispatcher asks every tick). */
function cachedReadings(file: string): QuotaReading[] | null {
  let key: string;
  try { const st = statSync(file); key = `${file}|${st.mtimeMs}|${st.size}`; } catch { return null; }
  if (cached?.key === key) return cached.readings;
  const readings = readQuotaReadings(file);
  cached = { key, readings };
  return readings;
}

/** A five-hour window at this share or more takes no request: the rotation passes over it (`EXHAUSTED_AT` in usage-window.ts). */
const FIVE_HOUR_SPENT_AT = 99;

/**
 * The five-hour window of the Claude account that will handle the next request.
 *
 * Without a rotation in front of the API that is the login the sampler reads.
 * When that account has no fresh reading (another writer covers the round
 * under a label of its own) the fullest fresh claude account counts, never the
 * newest: an idle account written a second ago must not open the brake while
 * the one in use is at 41%.
 *
 * Behind the account rotation (`rotating`) the login in the Keychain serves
 * nothing: the rotation sends each request to an account that still has room,
 * so the window that decides is the freest fresh account below the wall; with
 * every account at the wall, the fullest (the plan is spent, the hold's case).
 * Measured 18/12: the margin read 73-75% while the hub gave the two free
 * accounts 40% and 45% and the other four 100%, and ~40 cards waited.
 *
 * Null when there is none or all are stale. The reset is the one
 * `latestReadings` keeps fixed for the window, never "now plus five hours".
 */
export function currentFiveHour(
  nowMs: number = Date.now(),
  file: string = usageHistoryFile(),
  account: string | null = activeQuotaAccount(),
  rotating = false,
): { utilization: number; resetsAtMs: number; observedAtMs: number; account: string } | null {
  const fresh: { pct: number; t: number; resetsAtMs: number; account: string }[] = [];
  for (const r of cachedReadings(file) ?? []) {
    if (r.provider !== "claude" || !r.fiveH) continue;
    const observedAtMs = r.fiveH.t * 1000;
    if (nowMs - observedAtMs > FIVE_HOUR_READING_MAX_AGE_MS) continue;
    const resetsAtMs = r.fiveH.resetsAtMs ?? observedAtMs + FIVE_HOUR_MS;
    if (resetsAtMs <= nowMs) continue;
    fresh.push({ pct: r.fiveH.pct, t: r.fiveH.t, resetsAtMs, account: r.account });
  }
  if (!fresh.length) return null;
  const highestReading = (pool: typeof fresh) => pool.reduce((a, b) => (b.pct > a.pct || (b.pct === a.pct && b.t > a.t) ? b : a));
  let best: (typeof fresh)[number];
  if (rotating) {
    const open = fresh.filter((f) => f.pct < FIVE_HOUR_SPENT_AT);
    best = open.length
      ? open.reduce((a, b) => (b.pct < a.pct || (b.pct === a.pct && b.t > a.t) ? b : a))
      : highestReading(fresh);
  } else {
    const own = account ? fresh.filter((f) => f.account === account) : [];
    best = highestReading(own.length ? own : fresh);
  }
  return { utilization: best.pct, resetsAtMs: best.resetsAtMs, observedAtMs: best.t * 1000, account: best.account };
}

/** A 7-day reading older than this is not the week in force (same rule as the day quota). */
export const CLAUDE_READING_MAX_AGE_MS = 24 * 3_600_000;
const READINGS_TTL_MS = 60_000;
let ttlCache: { file: string; at: number; readings: QuotaReading[] | null } | null = null;

/** The history parsed at most once a minute: the rotation asks on every order() and rows(). */
function readingsWithin(ttlMs: number, nowMs: number, file: string): QuotaReading[] | null {
  if (ttlCache && ttlCache.file === file && nowMs - ttlCache.at < ttlMs) return ttlCache.readings;
  const readings = cachedReadings(file);
  ttlCache = { file, at: nowMs, readings };
  return readings;
}

/**
 * The sampler's last 7-day reading of one Claude account, as the cloud rotation's fallback quota.
 * The history is keyed by the profile email (the switcher label), so the label is tried first and the
 * switcher name only after it; a reading older than 24 h is ignored. Null = no usable reading.
 */
export function claudeReadingOf(
  keys: { label: string | null; name: string },
  nowMs: number = Date.now(),
  file: string = usageHistoryFile(),
): { fiveHour: number | null; sevenDay: number | null; resetsAtMs: number | null } | null {
  const readings = readingsWithin(READINGS_TTL_MS, nowMs, file)?.filter((r) => r.provider === "claude") ?? [];
  for (const key of [keys.label, keys.name]) {
    if (!key) continue;
    const row = readings.find((r) => r.account === key);
    if (!row?.week || nowMs - row.week.t * 1000 > CLAUDE_READING_MAX_AGE_MS) continue;
    return { fiveHour: null, sevenDay: row.week.pct, resetsAtMs: row.week.resetsAtMs ?? null };
  }
  return null;
}
