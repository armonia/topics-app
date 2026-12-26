import type { SideCallUsage } from '@/hooks/useProjectUsage';
import { shortTokens } from '../../../../shared/usage-amount';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * The side-call line of the usage panel: "N calls, M not measured, J failed,
 * T tokens". A count shows only when above zero. The tokens are the measured
 * calls alone, so naming the others is what keeps them from reading as free.
 */
export function sideCallsLine(c: SideCallUsage, locale: string, tr: Translate): string {
  const parts = [tr('usage.sideCalls', { n: c.calls })];
  if (c.unmeasured > 0) parts.push(tr('usage.sideCallsUnmeasured', { m: c.unmeasured }));
  if (c.failed > 0) parts.push(tr('usage.sideCallsFailed', { m: c.failed }));
  const tokens = c.byPurpose.reduce((sum, p) => sum + p.tokens, 0);
  if (tokens > 0) parts.push(tr('usage.tokens', { n: shortTokens(tokens, locale) }));
  return parts.join(', ');
}
