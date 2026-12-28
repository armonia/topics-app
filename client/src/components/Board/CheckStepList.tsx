/**
 * The declared checks of a round under way, one row each (KANBAN-CHECKLIVE-01).
 *
 * All the rows are there from the start, the ones to come in a fainter ink: a
 * list that grew at each start would push down what is under it. A row lights up
 * the moment its check starts and changes again when it ends.
 */
import { Check, CircleDashed, CircleHelp, CirclePause, Clock, X, type LucideIcon } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { STATUS_INK } from '@/lib/statusVisual';
import { Spinner } from '../Shared/Spinner';
import { useElapsedMs } from '../Chat/useElapsedMs';
import { formatDurationMs } from '../Chat/toolGrouping';
import { formatTurnElapsed } from '../../state/turnClock';
import type { CheckStep, CheckStepState } from '../../../../shared/check-steps';
import '../../lib/i18n-live-words';

const LOOK: Record<Exclude<CheckStepState, 'running'>, { icon: LucideIcon; ink: string }> = {
  waiting: { icon: CircleDashed, ink: 'text-app-text-muted' },
  queued: { icon: Clock, ink: 'text-app-text-secondary' },
  frozen: { icon: CirclePause, ink: 'text-app-text-secondary' },
  pass: { icon: Check, ink: STATUS_INK.ok },
  fail: { icon: X, ink: STATUS_INK.danger },
  unknown: { icon: CircleHelp, ink: STATUS_INK.wait },
  skipped: { icon: CircleDashed, ink: 'text-app-text-muted' },
};

function CheckStepRow({ step }: { step: CheckStep }) {
  const tr = useT();
  const locale = useLocale();
  const elapsed = formatTurnElapsed(useElapsedMs(step.since));
  const under = step.state === 'running' || step.state === 'queued' || step.state === 'frozen';
  const said = under
    ? tr(`board.task.checks.step.${step.state}`, { elapsed })
    : step.state === 'pass' || step.state === 'fail'
      ? formatDurationMs(step.ms ?? 0, locale)
      : tr(`board.task.checks.step.${step.state}`);
  const look = step.state === 'running' ? null : LOOK[step.state];
  return (
    <li data-testid="check-step" data-state={step.state} className={`flex items-center gap-1.5 ${step.state === 'waiting' ? 'text-app-text-muted' : ''}`}>
      <span className="flex h-3 w-3 shrink-0 items-center justify-center">
        {look ? <look.icon className={`h-3 w-3 ${look.ink}`} aria-hidden /> : <Spinner size="sm" tone="current" className="text-app-text-secondary" />}
      </span>
      <span className="min-w-0 truncate">{step.name}</span>
      <span className="ml-auto shrink-0 tabular-nums text-app-text-muted">{said}</span>
    </li>
  );
}

export function CheckStepList({ steps }: { steps: readonly CheckStep[] }) {
  return (
    <ul data-testid="check-steps" className="mt-1 space-y-0.5">
      {steps.map((step, i) => <CheckStepRow key={i} step={step} />)}
    </ul>
  );
}
