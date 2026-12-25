/**
 * The pages agents are using with no window showing them, said at the foot of the
 * column: they keep the app awake, so they are never open without a sign
 * (NATDEL-06). Nothing at all while there are none.
 */
import { useSyncExternalStore } from 'react';
import { Globe } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { tryHostname } from '@/lib/path-utils';
import { RAISED_CONTROL } from '@/lib/selectionStyles';
import { getUnattendedBrowserViews, subscribeUnattendedBrowserViews } from '../../lib/shell/nativeBrowserRoster';
import { getOffScreenPages } from '../../state/offScreenAgentPages';
import { RowChip } from './RowCountChip';

export function BackgroundPagesChip({ row, padLeft, padRight, floating }: {
  row: string;
  padLeft: string | number;
  padRight: string | number;
  /** Over the phone's lists with no band behind: the bar buttons' raised glass. */
  floating: boolean;
}) {
  const tr = useT();
  const ids = useSyncExternalStore(subscribeUnattendedBrowserViews, getUnattendedBrowserViews, getUnattendedBrowserViews);
  if (ids.size === 0) return null;
  const words = ids.size === 1 ? tr('sidebar.backgroundPages.one') : tr('sidebar.backgroundPages.many', { n: ids.size });
  const sites = [...new Set(getOffScreenPages().filter((p) => ids.has(p.contextId)).map((p) => tryHostname(p.url) || p.url))];
  return (
    <div className={row} style={{ paddingLeft: padLeft, paddingRight: padRight }}>
      <RowChip
        label={words}
        tip={tr('sidebar.backgroundPages.tip', { sites: sites.join(', ') })}
        onFill={false}
        testId="background-pages-chip"
        className={floating ? `${RAISED_CONTROL} raised-control-overlay edge-lit` : undefined}
      >
        <Globe size={11} aria-hidden="true" className="flex-shrink-0" />
        <span aria-hidden="true">{words}</span>
      </RowChip>
    </div>
  );
}
