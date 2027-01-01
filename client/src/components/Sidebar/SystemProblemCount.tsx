/**
 * How many problems the health check found: nothing when there are none, amber
 * for warnings, red as soon as one is an error. It ends the menu's «System» row.
 */
import '../../lib/i18n-user-menu-words';
import { useT } from '../../hooks/useT';
import { highestSeverity, useSystemHealth } from '../../state/systemHealth';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';

export function SystemProblemCount({ testId }: { testId: string }) {
  const tr = useT();
  const { problems } = useSystemHealth();
  if (!problems?.length) return null;
  const severity = highestSeverity(problems);
  return (
    <span
      data-testid={testId}
      data-severity={severity}
      className={`flex-shrink-0 font-medium tabular-nums ${severity === 'error' ? DANGER_TEXT : WARNING_TEXT}`}
    >
      {tr('system.rowProblems', { n: problems.length })}
    </span>
  );
}
