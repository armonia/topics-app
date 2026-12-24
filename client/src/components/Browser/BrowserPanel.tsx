/**
 * The browser panel where a layout mounts it: its own chunk, and in front of it,
 * for a tab with nowhere to go yet, the field that waits (`NewTabWaiting`).
 */
import type { ComponentProps } from 'react';
import { lazyWarm, warm, warmed } from '../../lib/lazyWarm';
import { loadedNewTabPage, loadNewTabPage } from '../../lib/newTabChunk';
import { isRealUrl } from '../../state/pane/browserPaneUrl';
import { loadBrowser } from '../../state/pane/panePreload';
import { NewTabGate } from './NewTabWaiting';

const Panel = lazyWarm(loadBrowser, (m) => m.RemoteBrowserPanel);

const isReady = () => !!warmed(loadBrowser) && !!loadedNewTabPage();
/** The panel and the page of a tab opened empty. */
export const loadBlankPanel = (): Promise<unknown> => Promise.all([warm(loadBrowser), loadNewTabPage()]);

export function BrowserPanel(props: ComponentProps<typeof Panel>) {
  return (
    <NewTabGate
      isReady={isReady}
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
