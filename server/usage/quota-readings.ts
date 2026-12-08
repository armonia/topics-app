/**
 * The latest quota reading per account, straight from the quota history file
 * (`history.jsonl`) the account reader writes. One source: the hub's pacing
 * and this view both end up on the same last sample, so a percentage shown
 * here is the percentage `usage-hub pace` prints (card 7526e05d).
 */
import { statSync } from "node:fs";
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
 * The five-hour window of the Claude account Topics reads, as the history file
 * has it: the freshest `5h` reading of any claude account (the sampler reads
 * the login Topics itself runs on). Null when there is none or it is stale.
 * The reset is the recorded one, else the reading plus the window's length,
 * the latest the window can still last.
 */
export function currentFiveHour(nowMs: number = Date.now(), file: string = usageHistoryFile()): { utilization: number; resetsAtMs: number; observedAtMs: number } | null {
  let best: QuotaReading["fiveH"] = null;
  for (const r of cachedReadings(file) ?? []) {
    if (r.provider !== "claude" || !r.fiveH) continue;
    if (!best || r.fiveH.t > best.t) best = r.fiveH;
  }
  if (!best) return null;
  const observedAtMs = best.t * 1000;
  if (nowMs - observedAtMs > FIVE_HOUR_READING_MAX_AGE_MS) return null;
  const resetsAtMs = best.resetsAtMs ?? observedAtMs + FIVE_HOUR_MS;
  if (resetsAtMs <= nowMs) return null;
  return { utilization: best.pct, resetsAtMs, observedAtMs };
}
