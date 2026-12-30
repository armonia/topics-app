/**
 * What the Usage page says from `GET /api/usage/quota` and from the accounts
 * the proxy reads (USAGE-40): whether the week lasts, who uses it, and whether
 * it goes faster than usual. Pure: each sentence of the page is decided here.
 */
import { againstUsual, wholeShares, USUAL_MIN_WEEKS, type QuotaUse, type QuotaUseDay, type QuotaUsePace, type QuotaUseRow } from '../../../shared/quota-use';
import type { ClaudeAccount } from './accountQuotas';
import type { QuotaReadingRow } from './hubUsage';

export type { QuotaUse, QuotaUseDay, QuotaUseRow } from '../../../shared/quota-use';

export function readQuotaUse(raw: unknown): QuotaUse | null {
  const r = raw as Partial<QuotaUse> | null;
  return r && typeof r === 'object' && typeof r.read === 'boolean' && typeof r.total === 'number' && !!r.views && Array.isArray(r.week) && !!r.pace ? (r as QuotaUse) : null;
}

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

/** An account that can still take work, with what is left of its week. */
export interface QuotaTank { label: string; left: number; resetsAtMs: number | null }

export interface QuotaForecast {
  /** When each account runs out before it renews; absent when it lasts. */
  endsAt: Map<string, number>;
  /** No account has anything left from here; null when that never happens before they have all renewed. */
  dryAtMs: number | null;
  /** The first renewal after that. */
  backAtMs: number | null;
}

/**
 * Empties the accounts one after the other, in the order the proxy takes them,
 * filling each one again at its renewal, until all have renewed once.
 */
export function forecastQuota(tanks: readonly QuotaTank[], pointsPerHour: number, now: number): QuotaForecast {
  const left = tanks.map((t) => t.left);
  const resets = tanks.map((t) => (t.resetsAtMs !== null && t.resetsAtMs > now ? t.resetsAtMs : null));
  const renewed = tanks.map((_, i) => resets[i] === null);
  const endsAt = new Map<string, number>();
  tanks.forEach((t, i) => { if (left[i]! <= 0) endsAt.set(t.label, now); });
  let at = now;
  const end = now + WEEK;
  while (at < end) {
    const next = resets.reduce<number | null>((m, r) => (r !== null && (m === null || r < m) ? r : m), null);
    const i = left.findIndex((v) => v > 0);
    if (i < 0) return { endsAt, dryAtMs: at, backAtMs: next };
    if (pointsPerHour <= 0) break;
    const emptyAt = at + (left[i]! / pointsPerHour) * HOUR;
    if (next !== null && next <= emptyAt) {
      left[i]! -= ((next - at) / HOUR) * pointsPerHour;
      at = next;
      const back = resets.indexOf(next);
      left[back] = 100;
      resets[back] = null;
      renewed[back] = true;
      if (renewed.every(Boolean)) break;
      continue;
    }
    if (emptyAt >= end) break;
    left[i] = 0;
    at = emptyAt;
    if (!renewed[i] || tanks[i]!.resetsAtMs === null) endsAt.set(tanks[i]!.label, at);
  }
  return { endsAt, dryAtMs: null, backAtMs: null };
}

/**
 * The accounts with their week. The history's percent wins over the proxy's
 * for the same window, as in «Accounts and quotas»; an account at rest has not
 * begun its week. A reading a day old says nothing about today.
 */
export function withWeek(accounts: ClaudeAccount[], readings: QuotaReadingRow[] | null, now: number): ClaudeAccount[] {
  return accounts.map((a) => {
    const read = readings?.find((r) => r.provider === 'claude' && r.account.toLowerCase() === a.label.toLowerCase())?.week;
    const fresh = read && now - read.t * 1000 < 24 * 3_600_000 ? read : null;
    if (a.week) return fresh ? { ...a, week: { ...a.week, pct: Math.round(fresh.pct) } } : a;
    if (a.dormant) return { ...a, week: { pct: 0, resetsAtMs: null } };
    const resetsAtMs = fresh?.resetsAtMs ?? null;
    return fresh && (resetsAtMs === null || resetsAtMs > now) ? { ...a, week: { pct: Math.round(fresh.pct), resetsAtMs } } : a;
  });
}

/** The accounts work can go to, the one in use first, then as the proxy ranks them. */
export function tanksOf(accounts: readonly ClaudeAccount[]): QuotaTank[] {
  return [...accounts]
    .filter((a) => a.week !== null && a.state !== 'off' && a.state !== 'expired')
    .sort((a, b) => Number(b.active) - Number(a.active) || b.priority - a.priority)
    .map((a) => ({ label: a.label, left: Math.max(0, 100 - a.week!.pct), resetsAtMs: a.week!.resetsAtMs }));
}

export type QuotaAnswer =
  /** The pace or the week of the account in use was not read: nothing is promised. */
  | { kind: 'unknown'; why: 'pace' | 'week' }
  | { kind: 'lasts'; forecast: QuotaForecast; first: { label: string; endsAtMs: number | null; resetsAtMs: number | null; next: string | null; holds: string | null } }
  | { kind: 'ends'; forecast: QuotaForecast; dryAtMs: number; backAtMs: number | null };

/** Does it last until it renews? */
export function quotaAnswer(accounts: readonly ClaudeAccount[], pace: QuotaUsePace | null, now: number): QuotaAnswer {
  const tanks = tanksOf(accounts);
  const first = tanks[0];
  // A renewal nobody knows cannot be promised either.
  if (!first || accounts.some((a) => a.active && a.week === null) || tanks.every((t) => t.resetsAtMs === null)) return { kind: 'unknown', why: 'week' };
  // The server counts a reading as fresh when it was made; the answer may have waited since.
  if (!pace?.reliable || pace.lastReadMs === null || now - pace.lastReadMs > 2 * HOUR) return { kind: 'unknown', why: 'pace' };
  const forecast = forecastQuota(tanks, pace.pointsPerHour, now);
  if (forecast.dryAtMs !== null) return { kind: 'ends', forecast, dryAtMs: forecast.dryAtMs, backAtMs: forecast.backAtMs };
  const endsAtMs = forecast.endsAt.get(first.label) ?? null;
  const next = tanks.find((t, i) => i > 0 && t.left > 0)?.label ?? null;
  // Several may end one after the other before the one that reaches its renewal: that one is why it lasts.
  const holds = tanks.find((t, i) => i > 0 && t.left > 0 && !forecast.endsAt.has(t.label))?.label ?? null;
  return { kind: 'lasts', forecast, first: { label: first.label, endsAtMs, resetsAtMs: first.resetsAtMs, next, holds } };
}

/** What the folded accounts have between them: the least left, or how many still have some when one has nothing; null says nothing. */
export function foldedLeft(weeks: ReadonlyArray<number | null>): { least: number } | { some: number } | null {
  const left = weeks.filter((w) => w !== null).map((w) => Math.max(0, 100 - w));
  if (left.length === 0) return null;
  const least = Math.min(...left);
  if (least > 0) return { least };
  const some = left.filter((l) => l > 0).length;
  return some > 0 ? { some } : null;
}

/** The percents of a list, whole, adding up to the rounded total. */
export function percentsOf(rows: ReadonlyArray<{ points: number }>, total: number): number[] {
  return wholeShares(rows.map((r) => r.points), total);
}

/**
 * The total in words: «about a week and a half of one account». Half weeks,
 * because the readings are not finer than that; `whole` and `half` pick the sentence.
 */
export function weeksOf(total: number): { whole: number; half: boolean } {
  const halves = Math.round(total / 50);
  return { whole: Math.floor(halves / 2), half: halves % 2 === 1 };
}

/** The first `keep` rows and the named ones after them folded together; rows without a name are never folded. */
export function foldRows(rows: readonly QuotaUseRow[], keep = 5): { head: QuotaUseRow[]; folded: QuotaUseRow[]; tail: QuotaUseRow[] } {
  const named = rows.filter((r) => r.kind === 'item');
  const tail = rows.filter((r) => r.kind !== 'item');
  // One row alone is not worth a fold: it takes the same line.
  return named.length <= keep + 1 ? { head: named, folded: [], tail } : { head: named.slice(0, keep), folded: named.slice(keep), tail };
}

export type SpeedAnswer =
  | { kind: 'unknown'; weeks: number }
  | { kind: 'same' }
  | { kind: 'faster' | 'slower'; pct: number }
  | { kind: 'double' };

/** Faster than usual? Within a tenth it is the same. */
export function speedOf(week: readonly QuotaUseDay[]): SpeedAnswer {
  const ratio = againstUsual(week);
  if (ratio === null) return { kind: 'unknown', weeks: Math.min(USUAL_MIN_WEEKS, ...week.map((d) => d.weeks)) };
  if (ratio >= 2) return { kind: 'double' };
  const pct = Math.round(Math.abs(ratio - 1) * 100);
  return pct < 10 ? { kind: 'same' } : { kind: ratio > 1 ? 'faster' : 'slower', pct };
}
