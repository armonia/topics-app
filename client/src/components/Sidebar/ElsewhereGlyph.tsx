/**
 * «This tab is in another window», on a row of any kind (WINDOW-03). A chat row
 * already had it (`TopicItem`); this is the same mark for the others.
 */
import { AppWindow } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { usePaneStore } from '../../state/pane/store';
import { useSpaceWindows } from '../../state/windowPresence';
import { spaceWindowId } from '../../lib/windowRole';
import { windowHolding } from '../../lib/windowTabs';

export function ElsewhereGlyph({ paneId }: { paneId: string }) {
  const tr = useT();
  const spaceWindows = useSpaceWindows();
  const elsewhere = usePaneStore((s) => windowHolding(paneId, {
    panes: s.panes, spaces: s.spaces, ownSpace: spaceWindowId(), spaceWindows,
  }) !== null);
  if (!elsewhere) return null;
  return (
    <span className="flex flex-shrink-0 items-center text-app-text-tertiary" title={tr('topic.openElsewhere')} aria-label={tr('topic.openElsewhere')} data-elsewhere="true">
      <AppWindow size={12} />
    </span>
  );
}
