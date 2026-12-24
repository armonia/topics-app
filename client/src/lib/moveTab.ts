/** How a tab goes from one window to another, and which one holds it (WINDOW-01,
 *  -03, -07). Apart from `windowTabs.ts`: nothing asks for it before the first paint. */
import type { Pane, SpaceMeta } from '../state/pane/types';
import { resolvePaneSpace } from '../state/pane/reducers/spaces';
import { generateUUID } from '../utils/uuid';
import { isTauri, isTauriMac } from './shell/index';
import { beginNativeViewMovesToAnotherWindow } from './shell/nativeBrowserViews';
import { tauriInvoke } from './shell/tauri';
import { TEAR_OFF_EVENT, WINDOW_SPACE_PREFIX, type TearOffDetail } from './windowTabs';

export function createWindowSpaceId(): string {
  return `${WINDOW_SPACE_PREFIX}${generateUUID()}`;
}

interface Whereabouts {
  panes: Record<string, Pane>;
  spaces: Record<string, SpaceMeta>;
  /** The group this window is pinned to, `null` in the main one. */
  ownSpace: string | null;
  /** Groups that live in ANOTHER window, with its label. */
  spaceWindows: ReadonlyMap<string, string>;
}

/**
 * The label of the other window that shows `paneId`, or `null` when the tab is
 * this window's own, or open nowhere. Everything without a window of its own
 * lives in the main one.
 */
export function windowHolding(paneId: string, at: Whereabouts): string | null {
  const pane = at.panes[paneId];
  if (!pane) return null;
  const space = resolvePaneSpace(pane, at.spaces);
  if (space === at.ownSpace) return null;
  return at.spaceWindows.get(space) ?? (at.ownSpace ? 'main' : null);
}

/** The row just dragged or clicked keeps the keyboard focus, and with it its
 *  closing circle, which covers the "in another window" mark. The tab is gone
 *  from here, and so is the reason to hold the focus. */
export function letGoOfRow(): void {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

/** Bring `label` to the front with `paneId` in view. `false`: no such window here. */
export async function showPaneInWindow(label: string, paneId: string, adopt = false, data: Pane | null = null): Promise<boolean> {
  if (!isTauri || !label) return false;
  try {
    const shown = (await tauriInvoke<boolean>('window_show_pane', { label, pane: paneId, adopt, data })) === true;
    if (shown) letGoOfRow();
    return shown;
  } catch {
    return false;
  }
}

/** Ask this window to move these tabs into a new one. `false` anywhere but on
 *  the Mac app, where the caller keeps its own pop-out. */
export function requestTearOff(paneIds: string[]): boolean {
  if (!isTauriMac || paneIds.length === 0) return false;
  return !window.dispatchEvent(new CustomEvent<TearOffDetail>(TEAR_OFF_EVENT, { detail: { paneIds }, cancelable: true }));
}

/** A tab of a torn-off window goes back to the main one. */
export function reattachPane(paneId: string): void {
  beginNativeViewMovesToAnotherWindow();
  void showPaneInWindow('main', paneId, true);
}
