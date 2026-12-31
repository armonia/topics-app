/**
 * THE DOOR TO THE SYSTEM PAGE (health, tools, memories, log), with the number
 * of problems the health check found in its tail: nothing when there are none,
 * amber for warnings, red as soon as one is an error. A row of the Settings
 * page, and the first of the menu's System level, whose own row says the same
 * number (`SystemProblemCount`).
 */
import { Stethoscope } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SYSTEM_ROW_IT from '../../lib/i18n-system-row-it';
import SYSTEM_ROW_EN from '../../lib/i18n-system-row-en';
import { highestSeverity, useSystemHealth } from '../../state/systemHealth';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { MenuRowButton } from '../Shared/MenuRowButton';

addCatalogue('it', SYSTEM_ROW_IT);
addCatalogue('en', SYSTEM_ROW_EN);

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

export function SystemMenuItem({ testId = 'menu-system-page', label, isMobile = false, onNavigate }: {
  testId?: string;
  label?: string;
  isMobile?: boolean;
  onNavigate?: () => void;
}) {
  const tr = useT();
  return (
    <MenuRowButton
      testId={testId}
      title={tr('system.rowTitle')}
      isMobile={isMobile}
      onClick={() => {
        onNavigate?.();
        window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'system-page' } }));
      }}
    >
      <Stethoscope size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{label ?? tr('system.row')}</span>
      <SystemProblemCount testId={`${testId}-count`} />
    </MenuRowButton>
  );
}
