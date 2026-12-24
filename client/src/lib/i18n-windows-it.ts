/** The words of a tab dragged to another window: they travel
 *  with `windowTabsRuntime.ts` and the way back. */
import type { Dict } from './i18n-types';

const WINDOWS_IT: Dict = {
  'window.drag.releaseNew': 'Rilascia per aprire una finestra qui',
  'window.drag.releaseThere': 'Rilascia per spostarla in questa finestra',
  'window.drag.escHint': 'la tab torna al suo posto',
  'window.reattach': 'Riporta',
  'window.reattach.hint': 'Riporta questa tab nella finestra principale',
};

export default WINDOWS_IT;
