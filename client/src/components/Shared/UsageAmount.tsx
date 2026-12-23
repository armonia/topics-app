import { useLocale, useT } from '../../hooks/useT';
import { usageAmount, type UsageFigures } from '../../lib/usageAmount';

/** What a piece of work consumed, in the unit `usageAmount` picks: the one component for every surface that shows consumption. */
export function UsageAmount({ className, testId = 'usage-amount', precise, ...figures }: UsageFigures & { className?: string; testId?: string; precise?: boolean }) {
  const amount = usageAmount(figures, useLocale(), useT(), precise);
  if (!amount) return null;
  return <span data-testid={testId} data-unit={amount.unit} className={className}>{amount.text}</span>;
}
