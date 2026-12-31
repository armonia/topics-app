import '../../lib/i18n-perf-words';
import { Gauge } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { useInteractionFacts } from './useInteractionFacts';

/**
 * The rows of the perf panel about the page's own responsiveness: how long the
 * slowest interaction of this session took, the p95 over all of them, and the
 * writes the browser refused. Everything here is a number the page measured on
 * itself since it loaded; `check:inp-shell` is what judges it against a budget.
 */
export function InteractionRows() {
  const tr = useT();
  const { worst, p95, storage } = useInteractionFacts();
  return (
    <div className="space-y-0.5" data-testid="perf-interaction">
      <div className="flex items-center justify-between px-0.5">
        <span className="flex shrink-0 items-center gap-1.5 text-mini text-app-text-muted">
          <Gauge size={12} /> {tr('perf.interaction.heading')}
        </span>
        <span className={`min-w-0 truncate pl-2 text-mini font-medium tabular-nums ${worst.color}`} data-testid="perf-interaction-worst" title={worst.target}>
          {worst.text}
        </span>
      </div>
      {p95 && (
        <div className="px-0.5 text-mini text-app-text-muted tabular-nums" data-testid="perf-interaction-p95">
          {p95}
        </div>
      )}
      <div className={`px-0.5 text-mini tabular-nums ${storage.color}`} data-testid="perf-storage" title={storage.title}>
        {storage.text}
      </div>
    </div>
  );
}
