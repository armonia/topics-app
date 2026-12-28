/**
 * The saving against the list price (hub-smistamento, HUBBR-12), with the
 * curve of the plans paying for themselves and what Muse took off Claude.
 */
import type { ReactNode } from 'react';
import { TrendingUp } from 'lucide-react';
import { useLocale } from '../../hooks/useT';
import { savingCurve, tokenParts, type HubUsage, type PlanCost } from '../../lib/hubUsage';
import { Box } from './hubUsageUi';
import { toneAt, type Tr } from './hubUsageFormat';

type QuotaOf = (usd: number) => string;

/** The list price summed day by day against what the plans cost so far: where the plans paid for themselves. */
function SavingCurve({ usage, planUsd, tr }: { usage: HubUsage; planUsd: number; tr: Tr }) {
  const curve = savingCurve(usage, planUsd);
  if (curve.length === 0) return null;
  const W = 600;
  const H = 96;
  const top = Math.max(1e-9, ...curve.map((p) => Math.max(p.list, p.plan)));
  const x = (i: number) => (curve.length <= 1 ? W / 2 : (i / (curve.length - 1)) * W);
  const y = (v: number) => H - 3 - (v / top) * (H - 8);
  const line = (k: 'list' | 'plan') => curve.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join(' ');
  return (
    <div data-testid="hub-usage-saving-curve" className="border-t border-app-border-subtle px-3 pb-2 pt-2">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-24 w-full" role="img" aria-label={tr('hubUsage.curve.aria')}>
        <path d={line('list')} fill="none" className={toneAt(0).stroke} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        <path d={line('plan')} fill="none" className="stroke-app-text-muted" strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-mini tabular-nums text-app-text-muted">
        <span className="inline-flex items-center gap-1"><i className={`inline-block h-0.5 w-3 ${toneAt(0).bg}`} />{tr('hubUsage.curve.list')}</span>
        <span className="inline-flex items-center gap-1"><i className="inline-block h-0 w-3 border-t border-dashed border-app-text-muted" />{tr('hubUsage.curve.plan')}</span>
      </div>
    </div>
  );
}

export function Saving({ usage, planCost, ratio, museTokens, reading = false, quotaOf, tr }: {
  usage: HubUsage | null; planCost: PlanCost | null; ratio: string | null; museTokens: number | null; reading?: boolean; quotaOf: QuotaOf; tr: Tr;
}) {
  const locale = useLocale();
  const m = museTokens === null ? null : tokenParts(museTokens, locale);
  let curve: ReactNode = null;
  if (usage && planCost) curve = <SavingCurve usage={usage} planUsd={planCost.usd} tr={tr} />;
  return (
    <Box testId="hub-usage-saving" icon={<TrendingUp size={13} />} title={tr('hubUsage.saving')} meta={tr('hubUsage.savingMeta')}>
      <div className="grid grid-cols-2 gap-4 px-3 py-2.5 tabular-nums @max-2xl:grid-cols-1">
        <div>
          <div className="text-mini text-app-text-muted">{tr('hubUsage.savingClaude')}</div>
          <div className="text-title font-semibold text-app-text">{ratio ?? '-'} <span className="text-mini font-normal text-app-text-muted">{tr('hubUsage.saved')}</span></div>
          {usage && planCost && <div className="text-mini text-app-text-muted">{tr('hubUsage.savingLine', { share: quotaOf(usage.totals.listUsd), n: planCost.plans })}</div>}
          {planCost && planCost.unpriced > 0 && <div className="text-mini text-app-text-muted">{tr('hubUsage.unpriced', { n: planCost.unpriced })}</div>}
        </div>
        <div>
          <div className="text-mini text-app-text-muted">{tr('hubUsage.savingMuse')}</div>
          {m ? (
            <>
              <div className="text-title font-semibold text-app-text">{m.value}{m.unit} <span className="text-mini font-normal text-app-text-muted">{tr('hubUsage.museTokens')}</span></div>
              <div className="text-mini text-app-text-muted">{tr('hubUsage.museLine')}</div>
            </>
          ) : <div className="text-mini text-app-text-muted">{tr(reading ? 'freshness.reading' : 'hubUsage.museNone')}</div>}
        </div>
      </div>
      {curve}
    </Box>
  );
}
