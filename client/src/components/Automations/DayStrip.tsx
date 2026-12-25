/** The rounds of the last 24 hours, one cell an hour, with the next one outlined. */
import { useT } from '../../hooks/useT';
import type { AutomationItem } from '../../lib/automationList';
import { dayStrip, type StripCell } from '../../lib/automations';

const CELL: Record<StripCell, string> = {
  ok: 'bg-emerald-500/75 dark:bg-emerald-400/70',
  error: 'bg-red-500 dark:bg-red-400',
  skipped: 'bg-app-text-faint/50',
  none: 'bg-app-hover',
  ahead: 'bg-transparent border border-dashed border-app-border-subtle',
  next: 'bg-transparent border border-primary',
};

export function DayStrip({ item, now, className = '' }: { item: Pick<AutomationItem, 'day' | 'next'>; now: number; className?: string }) {
  const tr = useT();
  const strip = dayStrip(item.day, now, item.next);
  const label = strip.runs === 0 ? tr('auto.strip.none')
    : `${tr(strip.runs === 1 ? 'auto.strip.runsOne' : 'auto.strip.runs', { n: strip.runs })}${strip.failed ? `, ${tr(strip.failed === 1 ? 'auto.strip.failedOne' : 'auto.strip.failed', { n: strip.failed })}` : ''}`;
  return (
    <span className={`flex min-w-0 items-center gap-1.5 ${className}`} title={label} data-testid="automation-strip-box">
      <span role="img" aria-label={label} className="grid h-3.5 min-w-0 flex-1 grid-cols-[repeat(24,minmax(0,1fr))] gap-0.5" data-testid="automation-strip" data-runs={strip.runs} data-failed={strip.failed}>
        {strip.cells.map((c, i) => (
          <i key={i} data-cell={c} className={`rounded-xs ${CELL[c]} ${i === strip.nowIndex ? 'outline outline-1 outline-offset-1 outline-app-text-muted' : ''}`} />
        ))}
      </span>
    </span>
  );
}
