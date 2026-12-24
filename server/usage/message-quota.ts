/**
 * WHAT ONE MESSAGE TOOK of an account's week, in points (100 = one whole week).
 *
 * The rule is the one of `splitPoints`: a call's share is hour points * its
 * weight / hour weight. `hour points / hour weight` is the same for every call
 * of the hour, so one factor per hour prices any message, also one that ended
 * after the last reading, with no map of messages to rebuild.
 *
 * The hour's weight is counted here from the messages themselves, not from the
 * calls of the project table: those miss the Claude Code chats whose transcript
 * is not linked, and on 2026-12-23 the shares of a week's messages added up to
 * 774 points of the 559 the accounts had really lost.
 *
 * It is an estimate that settles: the running hour is not split yet, so it uses
 * the rate of the last 24 hours until a reading closes it.
 *
 * NO READING, NO NUMBER. An hour nobody read lost an unknown amount, not zero,
 * and the first reading after a hole hands one hour the points of many: both
 * stay without a share (the row says the tokens). Two whole hours in a row must
 * have been read for the second to be priced.
 */
import type { Database } from "bun:sqlite";
import type { StoredMessage } from "../types";
import { engineMaker, modelMaker } from "../../shared/modelMaker";
import { isDirectProviderName } from "../../shared/direct-endpoints";
import { isMeteredProvider } from "../../shared/provider-labels";
import { HOUR_MS, QUOTA_RESET_MIN_DROP, type QuotaHistorySample } from "./person-usage";
import { callWeight } from "./project-calls";

/** A weight is a list price in micro-dollars. */
const MICRO_USD = 1_000_000;

export interface QuotaRates {
  /** First and last whole hour (since epoch) the reading covers; the last one is still running. */
  firstHour: number;
  lastHour: number;
  hours: QuotaHours;
  /** Points per unit of weight, by hour: only the hours read that lost something. */
  byHour: Record<number, number>;
  /** The same over the hours read of the last 24: for the running hour, and for one whose rise the whole-point readings did not show. */
  recent: number | null;
  /** Points per dollar of list price over the whole window: for a total that has no hour of its own. */
  pointsPerUsd: number | null;
}

export interface Spend { ts: number; weight: number }

/** Which hours (since epoch) the history can speak for. */
export interface QuotaHours {
  /** Hours with at least one weekly reading of a Claude account. */
  read: ReadonlySet<number>;
  /** Hours holding the rise of an account that had not been read in the hour before: the points of many hours at once. */
  jumped: ReadonlySet<number>;
}

export function quotaHours(lines: readonly QuotaHistorySample[]): QuotaHours {
  const read = new Set<number>();
  const jumped = new Set<number>();
  const prev = new Map<string, { hour: number; pct: number }>();
  for (const l of [...lines].sort((a, b) => a.t - b.t)) {
    const hour = Math.floor((l.t * 1000) / HOUR_MS);
    for (const [k, pct] of Object.entries(l.s ?? {})) {
      if (!k.startsWith("claude|") || !k.endsWith("|7d") || !Number.isFinite(pct)) continue;
      const p = prev.get(k);
      // What `pointsPerHour` counts as points: a rise, or the value after a weekly reset.
      if (p && hour - p.hour > 1 && (pct > p.pct || p.pct - pct >= QUOTA_RESET_MIN_DROP)) jumped.add(hour);
      read.add(hour);
      prev.set(k, { hour, pct });
    }
  }
  return { read, jumped };
}

/** A closed hour whose lost points are its own. */
const isPriced = (h: QuotaHours, hour: number): boolean => h.read.has(hour) && h.read.has(hour - 1) && !h.jumped.has(hour);

type Figures = Pick<StoredMessage, "timestamp" | "model" | "usagePromptTokens" | "usageCompletionTokens" | "cacheReadTokens" | "cacheCreationTokens" | "cacheCreation1hTokens">;

/** The message as spend of a Claude plan, or `null`: a GPT turn, an API key or a direct endpoint took nothing from those accounts. */
export function spendOf(m: Figures, provider: string | null | undefined): Spend | null {
  if (!(m.usagePromptTokens || m.usageCompletionTokens) || isMeteredProvider(provider) || isDirectProviderName(provider ?? "")) return null;
  const maker = m.model ? modelMaker(m.model, { name: provider ?? "" }).id : engineMaker(provider ?? "");
  const ts = Date.parse(m.timestamp);
  if (maker !== "anthropic" || !Number.isFinite(ts)) return null;
  // The message's cache columns are disjoint shares of the prompt (migration 070); a call's `cacheWrite` contains the one-hour part.
  const cacheWrite1h = m.cacheCreation1hTokens ?? 0;
  const cacheWrite = (m.cacheCreationTokens ?? 0) + cacheWrite1h;
  const cacheRead = m.cacheReadTokens ?? 0;
  const input = Math.max(0, (m.usagePromptTokens ?? 0) - cacheRead - cacheWrite);
  return { ts, weight: callWeight(m.model, { input, output: m.usageCompletionTokens ?? 0, cacheWrite, cacheRead, cacheWrite1h }) };
}

/** Every message of the window that took from a Claude plan. */
export function messageSpend(db: Database, sinceMs: number, untilMs: number): Spend[] {
  const rows = db.query(
    `SELECT m.timestamp timestamp, m.model model, t.provider provider, m.usage_prompt_tokens usagePromptTokens, m.usage_completion_tokens usageCompletionTokens,
        m.cache_read_tokens cacheReadTokens, m.cache_creation_tokens cacheCreationTokens, m.cache_creation_1h_tokens cacheCreation1hTokens
     FROM messages m LEFT JOIN topics t ON t.session_key = m.session_key
     WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ? AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0)`,
  ).all(new Date(sinceMs).toISOString(), new Date(untilMs).toISOString()) as Array<Figures & { provider: string | null }>;
  return rows.flatMap((m) => spendOf(m, m.provider) ?? []);
}

export function quotaRates(spend: readonly Spend[], points: ReadonlyMap<number, number>, hours: QuotaHours, sinceMs: number, untilMs: number): QuotaRates {
  const lastHour = Math.floor(untilMs / HOUR_MS);
  const weights = new Map<number, number>();
  for (const c of spend) {
    const h = Math.floor(c.ts / HOUR_MS);
    if (!isPriced(hours, h)) continue;
    weights.set(h, (weights.get(h) ?? 0) + c.weight);
  }
  const byHour: Record<number, number> = {};
  let recentPoints = 0;
  let recentWeight = 0;
  let allPoints = 0;
  let allWeight = 0;
  for (const [h, w] of weights) {
    const p = points.get(h) ?? 0;
    allPoints += p;
    allWeight += w;
    if (w > 0 && p > 0) byHour[h] = p / w;
    if (h > lastHour - 24) { recentPoints += p; recentWeight += w; }
  }
  return { firstHour: Math.floor(sinceMs / HOUR_MS), lastHour, hours, byHour, recent: recentPoints > 0 ? recentPoints / recentWeight : null, pointsPerUsd: allPoints > 0 ? (allPoints / allWeight) * MICRO_USD : null };
}

/** The message's points, or `null` when the week's history cannot price it: the reader falls back to tokens. */
export function messageQuotaPct(m: Figures, rates: QuotaRates | null | undefined, provider?: string | null): number | null {
  const spend = rates ? spendOf(m, provider) : null;
  if (!rates || !spend) return null;
  const hour = Math.floor(spend.ts / HOUR_MS);
  if (hour < rates.firstHour) return null;
  const running = hour >= rates.lastHour;
  if (running ? !rates.hours.read.has(hour - 1) : !isPriced(rates.hours, hour)) return null;
  const rate = running ? rates.recent : rates.byHour[hour] ?? rates.recent;
  return rate === null ? null : spend.weight * rate;
}
