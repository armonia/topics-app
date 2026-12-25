import { cacheBreakdown, costBreakdown, safeNum } from '../../lib/cacheBreakdown';
import { friendlyModelLabel } from '../../lib/modelLabel';
import { onClaudePlan } from '../../../../shared/provider-labels';
import type { UsageUnit } from '../../../../shared/usage-amount';

/** Why the amount is in that unit. Tokens have two reasons: a missing history, or work no Claude plan paid for. */
export function whyKey(unit: UsageUnit, provider: string | null | undefined, model: string | null | undefined): string {
  return unit === 'tokens' && !onClaudePlan(provider, model) ? 'chat.meta.why.tokensOther' : `chat.meta.why.${unit}`;
}

export interface MetaDetailRow {
  label: string;
  value: string;
  /** A share of the row above it. */
  part?: boolean;
}

interface Figures {
  promptTokens?: number | null;
  completionTokens?: number | null;
  costCents?: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  cacheCreation1hTokens?: number | null;
  model?: string | null;
}

/**
 * The account of a turn, row by row. The shares of the consumption use the
 * cache-read rate of the message's own model: 0.05x on Opus 5.5, 0.1x where
 * the model is unknown.
 */
export function metaDetail(f: Figures, duration: string, locale: string, tr: (key: string, vars?: Record<string, string | number>) => string): MetaDetailRow[] {
  const num = (n: number) => n.toLocaleString(locale);
  const cost = costBreakdown(f);
  const withShare = (n: number, cents: number) =>
    cost.known && cents > 0 ? `${num(n)} (${tr('chat.meta.shareOfUsage', { n: Math.round((cents / safeNum(f.costCents)) * 100) })})` : num(n);
  const prompt = safeNum(f.promptTokens);
  const completion = safeNum(f.completionTokens);
  const bd = cacheBreakdown(f);
  const written = bd.write5m + bd.write1h;

  const rows: MetaDetailRow[] = [];
  if (f.model) rows.push({ label: tr('chat.meta.model'), value: friendlyModelLabel(f.model) });
  if (duration) rows.push({ label: tr('chat.meta.duration'), value: duration });
  if (prompt > 0) rows.push({ label: tr('chat.meta.readTotal'), value: num(prompt) });
  if (bd.known && prompt > 0) {
    rows.push({ label: tr('chat.meta.fresh'), value: num(bd.fresh), part: true });
    rows.push({ label: tr('chat.meta.cacheRead'), value: withShare(bd.read, cost.cacheCents), part: true });
    if (written > 0) rows.push({ label: tr('chat.meta.cacheWrite'), value: withShare(written, cost.writeCents), part: true });
  }
  if (completion > 0) rows.push({ label: tr('chat.meta.producedTotal'), value: num(completion) });
  return rows;
}
