/**
 * THE ONE CHOICE OF UNIT for what a piece of work consumed. The person pays a
 * plan, so consumption is a share of an account's week; dollars at list price
 * are nobody's bill, except on a metered API key, where they are real money.
 * Without a quota history the honest unit is the token, never dollars.
 *
 * Shared, because the server writes sentences too (a cap that stops a card, a
 * paused project): the client and the server must never disagree on a figure.
 */
export type UsageUnit = 'quota' | 'currency' | 'tokens';

/** How the board's engines are paid for (`server/providers/machine-payment.ts`): dollars exist only where some work is billed per call. */
export type MachinePayment = 'plan' | 'metered' | 'mixed' | 'unknown';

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
export function money(cents: number, locale: string): string {
  const fmt = (v: number) => new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
  return cents > 0 && cents < 0.5 ? `<${fmt(0.01)}` : fmt(cents / 100);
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

/**
 * A token count the way the menus and sidebars say it, in the reader's locale:
 * `950`, `4,9 k` (one decimal under 10k), `786 k`, `1,3 M`. The sidebar rows
 * used to carry three private copies that spelled the same number three ways.
 */
export function shortTokens(n: number, locale: string): string {
  const f = (v: number) => v.toLocaleString(locale, { maximumFractionDigits: 1 });
  const rounded = Math.round(n);
  if (rounded >= 999_500) return `${f(n / 1e6)} M`;
  if (rounded >= 10_000) return `${Math.round(n / 1e3)} k`;
  if (rounded >= 1_000) return `${f(n / 1e3)} k`;
  return String(rounded);
}

/** The two phrases around a figure, for text written outside the client's catalogues, which must say the same (`usageAmount.test.ts`). */
export const USAGE_WORDS = {
  it: { 'usage.quota.week': '{share} sett.', 'usage.tokens': '{n} token' }, // allow-italian: user-facing words
  en: { 'usage.quota.week': '{share} wk', 'usage.tokens': '{n} tokens' },
} as const;
export type UsageLocale = keyof typeof USAGE_WORDS;

/** `usageAmount` for a sentence with no catalogue at hand; `null` when nothing can be told. */
export function usageWords(f: UsageFigures, locale: UsageLocale): string | null {
  const words: Record<string, string> = USAGE_WORDS[locale];
  return usageAmount(f, locale, (key, vars) => (words[key] ?? key).replace(/\{(\w+)\}/g, (_, v: string) => String(vars?.[v] ?? '')))?.text ?? null;
}

export interface SpendFigures {
  spentCents: number;
  capCents: number;
  /** The tokens behind `spentCents`: what is said when the rate is missing. */
  tokens?: number | null;
  pointsPerUsd?: number | null;
}

/**
 * A spend and the cap it hit, in ONE unit. The cap stays stored in cents: this
 * only reads it. Without a rate the cap becomes the tokens those cents would
 * have bought at this spend's own mix, hence its «≈».
 */
export function spendWords(f: SpendFigures, locale: UsageLocale): { spent: string | null; cap: string | null } {
  const spent = usageWords({ listCents: f.spentCents, pointsPerUsd: f.pointsPerUsd, tokens: f.tokens }, locale);
  if (positive(f.pointsPerUsd)) return { spent, cap: usageWords({ listCents: f.capCents, pointsPerUsd: f.pointsPerUsd }, locale) };
  const cap = positive(f.tokens) && positive(f.spentCents) ? usageWords({ tokens: (f.tokens * f.capCents) / f.spentCents }, locale) : null;
  return { spent, cap: cap && `≈${cap}` };
}
