import { CONTEXT_WARN_PERCENT } from '../../../shared/context-thresholds';
import type { ContextMeasure } from '../../../shared/task-countdown';

/** Is this session close enough to compaction to say so unasked? Below it, the figure is in the hover and in the panel. */
export function asksForAttention(measure: ContextMeasure | null | undefined): measure is ContextMeasure {
  return !!measure && measure.windowTokens > 0 && (measure.usedTokens / measure.windowTokens) * 100 >= CONTEXT_WARN_PERCENT;
}
