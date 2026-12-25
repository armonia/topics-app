import { useLocale, useT } from '../../hooks/useT';
import { useQuotaRate } from '../../state/quotaRate';
import { usageAmount, type UsageFigures } from '../../../../shared/usage-amount';

/** What a piece of work consumed, in the unit `usageAmount` picks: the one component for every surface that shows consumption. */
export function UsageAmount({ className, testId = 'usage-amount', ...figures }: UsageFigures & { className?: string; testId?: string }) {
  const amount = usageAmount({ pointsPerUsd: useQuotaRate(), ...figures }, useLocale(), useT());
  if (!amount) return null;
  return <span data-testid={testId} data-unit={amount.unit} className={className}>{amount.text}</span>;
}
