import { weekElapsedPct } from '../../../lib/accountQuotas';
import type { QuotaLine } from '../../../lib/quotaLines';
import { useT } from '../../../hooks/useT';
import { QuotaBar } from '../QuotaBar';

/** The two windows of who runs this group, the same bars as the Settings page. */
export function GroupQuota({ line, label }: { line: QuotaLine; label: string }) {
  const tr = useT();
  const bars = [
    { id: 'fiveH', pct: line.fiveH.pct, mark: null },
    { id: 'week', pct: line.week.pct, mark: weekElapsedPct(line.week.resetsAtMs) },
  ];
  return (
    <div data-testid="model-group-quota" className="grid grid-cols-2 gap-x-3 px-3 pb-1.5">
      {bars.map((b) => (
        <span key={b.id} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-2 text-mini text-app-text-secondary">
          {tr(`quotaBar.${b.id}`)}
          <QuotaBar label={`${label}, ${tr(`quotaBar.${b.id}`)}`} pct={b.pct} mark={b.mark} />
        </span>
      ))}
    </div>
  );
}
