/**
 * «Riporta», at the top right of a torn-off window (WINDOW-07): the tab in front
 * goes back to the main window, as the entry of its menu does. The window closes
 * when it was the last one.
 */
import { CornerUpLeft } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { usePaneStore } from '../../state/pane/store';
import { NO_DRAG_REGION } from '../../lib/shell/dragRegion';
import { isWindowSpace, reattachPane } from '../../lib/windowTabs';
import { spaceWindowId } from '../../lib/windowRole';

export function ReattachButton({ paneId }: { paneId: string | null }) {
  const tr = useT();
  const here = usePaneStore((s) => !!paneId && !!s.panes[paneId]);
  if (!here || !isWindowSpace(spaceWindowId())) return null;
  return (
    <button
      type="button"
      data-testid="window-reattach"
      title={tr('window.reattach.hint')}
      onClick={() => reattachPane(paneId!)}
      className="app-no-drag mr-1.5 flex h-7 flex-shrink-0 items-center gap-1.5 self-center rounded-md border border-app-border bg-app-surface px-2.5 text-compact text-app-text transition-colors hover:bg-app-hover"
      {...NO_DRAG_REGION}
    >
      <CornerUpLeft size={13} aria-hidden />
      {tr('window.reattach')}
    </button>
  );
}
