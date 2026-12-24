/**
 * «Riporta», at the top right of a torn-off window (WINDOW-07): the tab in front
 * goes back to the main window, as the entry of its menu does. The window closes
 * when it was the last one.
 */
import { CornerUpLeft } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';
import { usePaneStore } from '../../state/pane/store';
import { NO_DRAG_REGION } from '../../lib/shell/dragRegion';
import { isWindowSpace } from '../../lib/windowTabs';
import { reattachPane } from '../../lib/moveTab';
import { addCatalogue } from '../../lib/i18n';
import WINDOWS_IT from '../../lib/i18n-windows-it';
import WINDOWS_EN from '../../lib/i18n-windows-en';
import { spaceWindowId } from '../../lib/windowRole';

addCatalogue('it', WINDOWS_IT);
addCatalogue('en', WINDOWS_EN);

export function ReattachButton({ paneId }: { paneId: string | null }) {
  const tr = useT();
  const here = usePaneStore((s) => !!paneId && !!s.panes[paneId]);
  if (!here || !isWindowSpace(spaceWindowId())) return null;
  return (
    <span className="app-no-drag mr-1.5 flex flex-shrink-0 self-center" {...NO_DRAG_REGION}>
      <Button variant="outline" size="compact" icon={CornerUpLeft} title={tr('window.reattach.hint')} testId="window-reattach" onClick={() => reattachPane(paneId!)}>
        {tr('window.reattach')}
      </Button>
    </span>
  );
}
