import { Gauge } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { CONTEXT_WARN_PERCENT } from '../../../../shared/context-thresholds';
import { sessionWeight, type ContextMeasure } from '../../../../shared/task-countdown';
import { fmtTok } from './format';
import { contextLevelInk } from '../../lib/contextLevelInk';

const weigh = (measure: ContextMeasure) => sessionWeight({ ...measure, billableTokens: 0, cacheReadTokens: 0, costCents: 0 });

/** Is this session close enough to compaction to say so unasked? Below it, the figure is in the hover and in the panel. */
export function asksForAttention(measure: ContextMeasure | null | undefined): measure is ContextMeasure {
  return !!measure && (weigh(measure).percent ?? 0) >= CONTEXT_WARN_PERCENT;
}

/**
 * The share of the model window a session fills, as one chip, once it asks for
 * attention. The one place that draws it: the card, a sub-agent's row, the
 * lists. Nothing without a measure from the provider: no percent is better
 * than a guessed one.
 */
export function ContextShare({ measure, className = '' }: { measure: ContextMeasure | null | undefined; className?: string }) {
  const tr = useT();
  if (!asksForAttention(measure)) return null;
  const w = weigh(measure);
  return (
    <span
      data-testid="context-share"
      title={tr('board.weight.contextTitle', { used: fmtTok(measure.usedTokens), pct: w.percent! })}
      className={`inline-flex items-center gap-1 whitespace-nowrap tabular-nums ${contextLevelInk(w.level) || 'text-app-text-secondary'} ${className}`}
    >
      <Gauge size={11} aria-hidden="true" />{w.estimated ? '≈ ' : ''}{w.percent}%
    </span>
  );
}
