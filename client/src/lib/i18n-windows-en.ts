/** The words of a tab dragged to another window: they travel
 *  with `windowTabsRuntime.ts` and the way back. */
import type { Dict } from './i18n-types';

const WINDOWS_EN: Dict = {
  'window.drag.releaseNew': 'Release to open a window here',
  'window.drag.releaseThere': 'Release to move it to this window',
  'window.drag.escHint': 'the tab goes back to its place',
  'window.reattach': 'Bring back',
  'window.reattach.hint': 'Bring this tab back to the main window',
};

export default WINDOWS_EN;
