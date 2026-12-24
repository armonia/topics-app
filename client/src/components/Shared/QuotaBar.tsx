/**
 * ONE WINDOW OF A QUOTA, drawn the same in the two places that compare them:
 * the rows of the Agents page and the headings of the model selector. The tick
 * is where a steady pace would be by now.
 */
import { HOT_QUOTA_AT } from '../Sidebar/hotQuota';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { useT } from '../../hooks/useT';

export function QuotaBar({ label, pct, mark = null, title, testId }: {
  label: string;
  pct: number | null;
  /** Percent of the window already gone. */
  mark?: number | null;
  title?: string;
  testId?: string;
}) {
  const tr = useT();
  const hot = pct !== null && pct >= HOT_QUOTA_AT;
  const shown = pct === null ? null : Math.round(pct);
  return (
    <span data-testid={testId} data-pct={shown ?? ''} title={title} className="grid min-w-0 grid-cols-[minmax(0,1fr)_2.25rem] items-center gap-2 text-compact tabular-nums">
      <span role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={shown ?? 0} aria-valuetext={shown === null ? '-' : `${shown}%`} className="relative h-1.5 rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
        {shown !== null && <i className={`block h-full rounded-full ${hot ? 'bg-amber-500' : 'bg-app-text-tertiary'}`} style={{ width: `${Math.min(100, Math.max(0, shown))}%` }} />}
        {mark !== null && <span title={tr('quotaBar.mark', { pct: Math.round(mark) })} className="absolute -bottom-1 -top-1 w-0.5 rounded-full bg-app-text" style={{ left: `${Math.min(99, Math.max(0, mark))}%` }} />}
      </span>
      <span className={`text-right ${hot ? `font-semibold ${WARNING_TEXT}` : 'text-app-text'}`}>{shown === null ? '-' : `${shown}%`}</span>
    </span>
  );
}
