/**
 * "9% of 15%" with a small bar: a project's share of the Claude week against
 * its cap in force, on the project selector's rows (USAGE-33). Amber from 80%
 * of the cap, red at or past it. Nothing when the hub does not know the project.
 */
import { useT } from '../../hooks/useT';
import { formatPct as fmt, useWeeklyBudget } from '../../hooks/useWeeklyBudgets';

export function WeeklyBudgetMeter({ path }: { path: string }) {
  const tr = useT();
  const row = useWeeklyBudget(path);
  if (!row) return null;
  const ratio = row.capPct > 0 ? row.usedPct / row.capPct : 0;
  const tone = ratio >= 1 ? 'over' : ratio >= 0.8 ? 'warn' : 'ok';
  const fill = tone === 'over' ? 'bg-rose-500' : tone === 'warn' ? 'bg-amber-500' : 'bg-emerald-500';
  const ink = tone === 'over' ? 'text-rose-600 dark:text-rose-400' : tone === 'warn' ? 'text-amber-600 dark:text-amber-400' : 'text-app-text-muted';
  const label = tr('weeklyBudget.meter', { used: fmt(row.usedPct), cap: fmt(row.capPct) });
  const title = tr(`weeklyBudget.meter.title.${row.capSource}`, { used: fmt(row.usedPct), cap: fmt(row.capPct), base: fmt(row.baseCapPct) });
  return (
    <span data-testid="weekly-budget-meter" data-tone={tone} title={title} className="ml-1 flex shrink-0 items-center gap-1">
      <span className={`text-mini leading-none tabular-nums ${ink}`}>{label}</span>
      <span aria-hidden className="relative h-1 w-8 overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
        <span className={`absolute inset-y-0 left-0 rounded-full ${fill}`} style={{ width: `${Math.min(100, Math.round(ratio * 100))}%` }} />
      </span>
    </span>
  );
}
