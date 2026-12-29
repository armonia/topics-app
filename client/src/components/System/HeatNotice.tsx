import { useState } from 'react';
import { Thermometer } from 'lucide-react';
import { heatExplained, heatSignal, heatStuck } from '../../../../shared/machine-heat-words';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import BRAKES_EN from '../../lib/i18n-brakes-en';
import BRAKES_IT from '../../lib/i18n-brakes-it';
import { chooseForHeat, resumeAllNow, useHeatClock, useMachineHeat } from '../../state/machineHeat';
import { noticeActions } from '../../state/notices';
import { SystemNotice, type NoticeAction } from './SystemNotice';

addCatalogue('it', BRAKES_IT);
addCatalogue('en', BRAKES_EN);

/** «Mac busy» apart from what weighs and until when, which are what must stay in sight. */
function splitSignal(signal: string): { lead: string; title: string } {
  const at = signal.indexOf(' · ');
  return { lead: signal.slice(0, at), title: signal.slice(at + 3) };
}

/** The computer is busy: what weighs, what is held for it, when it goes on by itself, and how to go on now. */
export function HeatNotice() {
  const tr = useT();
  const heat = useMachineHeat();
  const now = useHeatClock(heat);
  const [failed, setFailed] = useState<string | null>(null);
  if (heat.level === 0) return null;
  // A press closes the explanation: a refusal opens it again, with what went wrong.
  const settle = (word: string) => (ok: boolean) => { setFailed(ok ? null : word); if (!ok) noticeActions.setOpen(true); };
  const choose = (choice: 'pause' | 'leave') => { void chooseForHeat(choice).then(settle('heat.choiceFailed')); };
  const stuck = heat.stuckSince !== null && !!heat.cause;
  const actions: NoticeAction[] = [
    ...((heat.waiting ?? 0) > 0 ? [{ label: tr('heat.resume'), testId: 'notice-heat-resume', run: () => { void resumeAllNow().then(settle('heat.resumeFailed')); } }] : []),
    { label: tr('heat.open'), testId: 'notice-heat-open', run: () => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'processes' } })) },
    ...(stuck ? [{ label: tr('heat.pause'), testId: 'notice-heat-pause', run: () => choose('pause') }, { label: tr('heat.leave'), testId: 'notice-heat-leave', run: () => choose('leave') }] : []),
  ];
  return (
    <SystemNotice id="heat" tone="wait" icon={<Thermometer size={14} aria-hidden="true" />} {...splitSignal(heatSignal(heat, now, tr))} actions={actions} testId="notice-heat">
      {heat.stuckSince !== null && <p>{heatStuck(heat, now, tr)}</p>}
      {heatExplained(heat, now, tr).map((line) => <p key={line}>{line}</p>)}
      {failed && <p role="alert">{tr(failed)}</p>}
    </SystemNotice>
  );
}
