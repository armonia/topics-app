/** «Usage»: how much of the week's quota is gone, amber only when it does not last until it renews. Opens the Usage page. */
import '../../lib/i18n-user-menu-words';
import { ChartNoAxesColumn } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { useWeekUse } from '../../state/weekUse';
import { MenuRowButton } from '../Shared/MenuRowButton';

export function WeekUseRow({ isMobile, onClose }: { isMobile: boolean; onClose: () => void }) {
  const tr = useT();
  const week = useWeekUse();
  const short = week?.short ? tr('userBar.weekShort') : undefined;
  return (
    <MenuRowButton testId="menu-usage" isMobile={isMobile} onClick={() => { onClose(); window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'dashboard' } })); }}>
      <ChartNoAxesColumn size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{tr('userBar.usage')}</span>
      {week && (
        <span data-testid="menu-usage-week" data-short={week.short || undefined} title={short} className={`flex-shrink-0 tabular-nums ${week.short ? WARNING_TEXT : 'text-app-text-secondary'}`}>
          {tr('userBar.week', { pct: week.pct })}
          {short && <span className="sr-only">, {short}</span>}
        </span>
      )}
    </MenuRowButton>
  );
}
