import { Timer, TrendingUp } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { workMeasure, type WorkClock } from '../../../../shared/work-measure';
import { countdownText, countdownTitle } from '../../lib/etaText';
import { useSharedNow } from '../../state/useSharedNow';

/**
 * How long work in progress still has to go, or by how much it is past its
 * estimate. The estimate is raised once, at three quarters: then the figure
 * turns amber and says it was re-estimated. Draws nothing without an estimate:
 * no figure beats a made-up one.
 */
export function TaskCountdown({ clock, className = '' }: { clock: WorkClock; className?: string }) {
  const tr = useT();
  const measure = workMeasure(clock, useSharedNow());
  if (!measure.estimate) return null;
  const { revised, overMs } = measure.estimate;
  const late = revised || overMs > 0;
  const Icon = late ? TrendingUp : Timer;
  return (
    <span
      data-testid="card-countdown"
      data-state={overMs > 0 ? 'over' : 'left'}
      data-revised={revised ? 'true' : 'false'}
      title={countdownTitle(tr, measure)}
      className={`inline-flex items-center gap-1 whitespace-nowrap tabular-nums ${late ? 'text-amber-600 dark:text-amber-400' : 'text-app-text-secondary'} ${className}`}
    >
      <Icon size={11} aria-hidden="true" />{countdownText(tr, measure)}
    </span>
  );
}
