import { shortTokens } from './formatTokens';

/**
 * THE ONE CHOICE OF UNIT for what a piece of work consumed. The person pays a
 * plan, so consumption is a share of an account's week; dollars at list price
 * are nobody's bill, except on a metered API key, where they are real money.
 * Without a quota history the honest unit is the token, never dollars.
 */
export type UsageUnit = 'quota' | 'currency' | 'tokens';

export interface UsageFigures {
  /** Estimated points of an account's week (100 = the whole week). */
  quotaPct?: number | null;
  /** The real spend, shown as money only when `metered`. */
  costCents?: number | null;
  /** A list price with no estimate of its own: it becomes a share through `pointsPerUsd`. */
  listCents?: number | null;
  pointsPerUsd?: number | null;
  tokens?: number | null;
  /** The work ran on an API key billed per call. */
  metered?: boolean;
}

const positive = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** The only money format of a model's work: two decimals, «<» under a cent. */
function money(cents: number, locale: string): string {
  const fmt = (v: number) => new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
  return cents < 0.5 ? `<${fmt(0.01)}` : fmt(cents / 100);
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** A share of the week: two decimals under 1%, one from there up; under a hundredth it says so. */
export function quotaShare(pct: number, locale: string): string {
  const fixed = (n: number, digits: number) => n.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (pct < 0.01) return `<${fixed(0.01, 2)}%`;
  // Rounded first: 0.996 is 1.0, not 1.00.
  return `≈${fixed(pct, Math.round(pct * 100) >= 100 ? 1 : 2)}%`;
}

export function usageAmount(f: UsageFigures, locale: string, tr: Translate): { unit: UsageUnit; text: string } | null {
  if (f.metered && positive(f.costCents)) return { unit: 'currency', text: money(f.costCents, locale) };
  const pct = f.quotaPct ?? (positive(f.listCents) && positive(f.pointsPerUsd) ? (f.listCents / 100) * f.pointsPerUsd : null);
  if (!f.metered && pct !== null && Number.isFinite(pct) && pct >= 0) return { unit: 'quota', text: tr('usage.quota.week', { share: quotaShare(pct, locale) }) };
  return positive(f.tokens) ? { unit: 'tokens', text: tr('usage.tokens', { n: shortTokens(f.tokens, locale) }) } : null;
}
