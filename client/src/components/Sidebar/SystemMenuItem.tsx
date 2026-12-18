/**
 * «SISTEMA» IN THE USER MENU: the door to the agents' system page, with the
 * number of problems the health check found in its tail (nothing when there
 * are none, amber for warnings, red as soon as one is an error).
 *
 * It was a row of its own at the foot of the column, above the user card. On
 * 18/12 it moved in here (asked: merge the System button into the user's
 * dropdown): one door at the foot of the column instead of two. The count
 * did not go behind the gesture with it, it rides on the card as a badge
 * (`IdentityBlock`), from the same store.
 */
import { Stethoscope } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SYSTEM_ROW_IT from '../../lib/i18n-system-row-it';
import SYSTEM_ROW_EN from '../../lib/i18n-system-row-en';
import { highestSeverity, useSystemHealth } from '../../state/systemHealth';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { menuRowClass } from './menuRow';

addCatalogue('it', SYSTEM_ROW_IT);
addCatalogue('en', SYSTEM_ROW_EN);

export function SystemMenuItem({ onNavigate }: { onNavigate?: () => void }) {
  const tr = useT();
  const { problems } = useSystemHealth();
  const count = problems?.length ?? 0;
  const severity = problems ? highestSeverity(problems) : null;
  return (
    <button
      type="button"
      data-testid="menu-system-page"
      title={tr('system.rowTitle')}
      onClick={() => {
        onNavigate?.();
        window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'system-page' } }));
      }}
      // The menu's own row: same gap and padding as the levels around it, so
      // the label starts on the same column (POPOVER_ITEM's gap is 2px less).
      className={menuRowClass(false)}
    >
      <Stethoscope size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{tr('system.row')}</span>
      {count > 0 && (
        <span
          data-testid="menu-system-page-count"
          data-severity={severity}
          title={tr('system.rowProblems', { n: count })}
          className={`flex-shrink-0 text-mini font-semibold tabular-nums ${severity === 'error' ? DANGER_TEXT : WARNING_TEXT}`}
        >
          {tr('system.rowProblems', { n: count })}
        </span>
      )}
    </button>
  );
}
