/** The two chunks of a tab opened empty: the browser panel and the new-tab page in it. */
import { loadBrowser } from '../state/pane/panePreload';
import { warm, warmed } from './lazyWarm';
import { loadedNewTabPage, loadNewTabPage } from './newTabChunk';

export const blankPanelReady = (): boolean => !!warmed(loadBrowser) && !!loadedNewTabPage();
export const loadBlankPanel = (): Promise<unknown> => Promise.all([warm(loadBrowser), loadNewTabPage()]);
