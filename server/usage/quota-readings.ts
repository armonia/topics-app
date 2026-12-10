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

/** Last sample of every `provider|account|7d|5h` key; later lines win, whatever the file order. */
export function latestReadings(samples: QuotaHistorySample[]): QuotaReading[] {
  const by = new Map<string, QuotaReading>();
  for (const l of samples) {
    for (const [k, v] of Object.entries(l.s ?? {})) {
      const [provider, account, win] = k.split("|");
      if (!provider || !account || !Number.isFinite(v) || (win !== "7d" && win !== "5h")) continue;
      const row = by.get(`${provider}|${account}`) ?? { provider, account, week: null, fiveH: null };
      by.set(`${provider}|${account}`, row);
      const slot = win === "7d" ? "week" : "fiveH";
      if (!row[slot] || l.t >= row[slot]!.t) {
        const reset = l.r?.[k];
        row[slot] = { pct: v, t: l.t, ...(typeof reset === "number" && Number.isFinite(reset) ? { resetsAtMs: reset * 1000 } : {}) };
      }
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
const FIVE_HOUR_MS = 5 * 3_600_000;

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

/**
 * The five-hour window of the Claude account Topics actually uses: the login
 * the sampler reads. When that account has no fresh reading (another writer
 * covers the round under a label of its own) the fullest fresh claude account
 * counts, never the newest: an idle account written a second ago must not
 * open the brake while the one in use is at 41%.
 * Null when there is none or all are stale. The reset is the recorded one,
 * else the reading plus the window's length, the latest the window can last.
 */
export function currentFiveHour(
  nowMs: number = Date.now(),
  file: string = usageHistoryFile(),
  account: string | null = activeQuotaAccount(),
): { utilization: number; resetsAtMs: number; observedAtMs: number } | null {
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
  const own = account ? fresh.filter((f) => f.account === account) : [];
  const pool = own.length ? own : fresh;
  const best = pool.reduce((a, b) => (b.pct > a.pct || (b.pct === a.pct && b.t > a.t) ? b : a));
  return { utilization: best.pct, resetsAtMs: best.resetsAtMs, observedAtMs: best.t * 1000 };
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
