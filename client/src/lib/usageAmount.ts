import { formatCostCents } from '../components/Chat/toolGrouping';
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
  costCents?: number | null;
  tokens?: number | null;
  /** The work ran on an API key billed per call. */
  metered?: boolean;
}

const positive = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** `precise` is for the detail: a share under a tenth of a point shows its figure instead of «less than». */
export function usageAmount(f: UsageFigures, locale: string, tr: Translate, precise = false): { unit: UsageUnit; text: string } | null {
  if (f.metered && positive(f.costCents)) return { unit: 'currency', text: formatCostCents(f.costCents, locale) };
  if (!f.metered && typeof f.quotaPct === 'number' && Number.isFinite(f.quotaPct) && f.quotaPct >= 0) {
    if (precise && f.quotaPct > 0 && f.quotaPct < 0.1) return { unit: 'quota', text: tr('usage.quota.week', { n: f.quotaPct.toLocaleString(locale, { maximumSignificantDigits: 1 }) }) };
    if (f.quotaPct < 0.1) return { unit: 'quota', text: tr('usage.quota.under', { n: (0.1).toLocaleString(locale) }) };
    return { unit: 'quota', text: tr('usage.quota.week', { n: f.quotaPct.toLocaleString(locale, { maximumFractionDigits: f.quotaPct < 10 ? 1 : 0 }) }) };
  }
  return positive(f.tokens) ? { unit: 'tokens', text: tr('usage.tokens', { n: shortTokens(f.tokens, locale) }) } : null;
}
