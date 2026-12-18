/**
 * THE «SISTEMA» ROW at the foot of the sidebar: the door to the agents' system
 * page. Its tail is the number of problems T7 found, nothing when there are
 * none, amber for warnings and red as soon as one is an error.
 */
import { Stethoscope } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SYSTEM_ROW_IT from '../../lib/i18n-system-row-it';
import SYSTEM_ROW_EN from '../../lib/i18n-system-row-en';
import { highestSeverity, useSystemHealth } from '../../state/systemHealth';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { ROW_GLYPH, ROW_GLYPH_SLOT, ROW_TRAIL, TAB_LABEL_TYPE } from '../../lib/selectionStyles';
import { DoorRow } from './DoorRow';

addCatalogue('it', SYSTEM_ROW_IT);
addCatalogue('en', SYSTEM_ROW_EN);

export function SystemRow({ open, focused = false, onClose }: { open: boolean; focused?: boolean; onClose?: () => void }) {
  const tr = useT();
  const { problems } = useSystemHealth();
  const count = problems?.length ?? 0;
  const severity = problems ? highestSeverity(problems) : null;
  return (
    <DoorRow
      paneId="__system-page__"
      name={tr('system.row')}
      testId="sidebar-system"
      title={tr('system.rowTitle')}
      focused={focused}
      open={open}
      onOpen={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'system-page' } }))}
      onClose={onClose}
    >
      <span className={ROW_GLYPH_SLOT} data-row-glyph-slot="glyph">
        <Stethoscope size={ROW_GLYPH} className="text-app-text-secondary" aria-hidden="true" />
      </span>
      <span className={`min-w-0 flex-1 truncate text-left ${TAB_LABEL_TYPE}`}>{tr('system.row')}</span>
      {count > 0 && (
        <span
          data-testid="sidebar-system-count"
          data-severity={severity}
          title={tr('system.rowProblems', { n: count })}
          className={`${ROW_TRAIL} flex-shrink-0 text-mini tabular-nums ${severity === 'error' ? DANGER_TEXT : WARNING_TEXT}`}
        >
          {count}
        </span>
      )}
    </DoorRow>
  );
}
