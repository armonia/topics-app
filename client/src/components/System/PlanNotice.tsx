import { Clock3 } from 'lucide-react';
import { PLAN_DISPATCH_HOLD_AT, PLAN_USAGE_WARN_AT } from '../../../../shared/provider-hold';
import { useLocale, useT } from '../../hooks/useT';
import { openHome } from '../../lib/openHome';
import { usePlanUsage } from '../../state/planUsage';
import { useProviderHold } from '../../state/providerHold';
import { SystemNotice } from './SystemNotice';

/** The Claude plan is spent, or about to be: every turn would end refused until the reset. */
export function PlanNotice() {
  const tr = useT();
  const locale = useLocale();
  const hold = useProviderHold();
  const fiveHour = usePlanUsage()?.fiveHour ?? null;
  // Only when the number would change what someone does: below the warning line it is true and useless.
  const usage = !hold && fiveHour && fiveHour.utilization >= PLAN_USAGE_WARN_AT ? fiveHour : null;
  if (!hold && !usage) return null;
  const until = hold?.untilMs ?? usage?.resetsAtMs;
  const waiting = !!hold || ((usage?.utilization ?? 0) >= PLAN_DISPATCH_HOLD_AT && usage?.resetsAtMs != null);
  const heading = hold ? tr('statusBar.providerHold.heading') : tr('statusBar.planUsage.heading', { pct: Math.round(usage?.utilization ?? 0) });
  // Always include the day: a weekly reset cannot be described by an hour alone.
  const date = until == null ? tr('statusBar.providerHold.unknownReset')
    : new Date(until).toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  // On the line, today's reset is its hour and a later one its day: the whole date is in the explanation.
  const today = until != null && new Date(until).toDateString() === new Date().toDateString();
  const short = until == null ? null : new Date(until).toLocaleString(locale, today ? { hour: '2-digit', minute: '2-digit', hour12: false } : { day: 'numeric', month: 'short' });
  return (
    <SystemNotice
      id="plan" tone={waiting ? 'wait' : 'info'} icon={<Clock3 size={14} aria-hidden="true" />}
      title={short ? `${heading} · ${short}` : heading}
      testId={hold ? 'provider-hold-notice' : 'plan-usage-notice'}
      actions={[{ label: tr('home.providers'), run: (bar) => openHome('providers', null, bar, 'claude-code') }]}
    >
      <p>{tr(hold?.window === 'seven_day' ? 'statusBar.providerHold.week' : 'statusBar.providerHold.fiveHours')}</p>
      <p>{tr('statusBar.providerHold.reset', { date })}</p>
      <p>{tr(waiting ? 'statusBar.providerHold.queuePaused' : 'statusBar.planUsage.remaining')}</p>
      <p>{tr('statusBar.providerHold.otherChats')}</p>
    </SystemNotice>
  );
}
