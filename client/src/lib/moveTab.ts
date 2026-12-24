/** Pieces of a tab's move that nothing asks for at the start (WINDOW-01, -07). */
import { generateUUID } from '../utils/uuid';
import { beginNativeViewMovesToAnotherWindow } from './shell/nativeBrowserViews';
import { WINDOW_SPACE_PREFIX, showPaneInWindow } from './windowTabs';

export function createWindowSpaceId(): string {
  return `${WINDOW_SPACE_PREFIX}${generateUUID()}`;
}

/** A tab of a torn-off window goes back to the main one. */
export function reattachPane(paneId: string): void {
  beginNativeViewMovesToAnotherWindow();
  void showPaneInWindow('main', paneId, true);
}
