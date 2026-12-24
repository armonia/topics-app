/**
 * The browser panel where a layout mounts it: its own chunk, and in front of it,
 * for a tab with nowhere to go yet, the field that waits (`NewTabWaiting`).
 */
import type { ComponentProps, ComponentType } from 'react';
import { blankPanelReady, loadBlankPanel } from '../../lib/blankPanel';
import { lazyWarm } from '../../lib/lazyWarm';
import { isRealUrl } from '../../state/pane/browserPaneUrl';
import { loadBrowser } from '../../state/pane/panePreload';
import { NewTabGate } from './NewTabWaiting';
import type { RemoteBrowserPanel } from './RemoteBrowserPanel';

type Props = ComponentProps<typeof RemoteBrowserPanel>;

const Panel: ComponentType<Props> = lazyWarm(loadBrowser, (m) => m.RemoteBrowserPanel);

export function BrowserPanel(props: Props) {
  return (
    <NewTabGate
      isReady={blankPanelReady}
      load={loadBlankPanel}
      blank={!isRealUrl(props.initialUrl) && !props.navigateUrl}
      seat={props.newTab}
      projectPath={props.projectPath}
      active={props.isVisible ?? true}
    >
      <Panel {...props} />
    </NewTabGate>
  );
}
