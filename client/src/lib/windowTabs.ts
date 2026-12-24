/**
 * Which window a tab lives in, and how it goes from one to another (WINDOW-01,
 * -02, -03).
 *
 * A tab dragged out gets a group of its own in a window of its own: the same
 * live window a group detached by hand has (`popOutSpace`), so tabs of every
 * kind work in it and nothing is closed to move them. The difference is only
 * that this group exists FOR the window: it is not listed among the user's
 * groups, and when the window closes its tabs go back to the main one.
 */
import type { Pane } from '../state/pane/types';
import { isTauriMac } from './shell/index';

/** In the ID and not in a new field: the id crosses every older client's
 *  whitelist, a new field would be erased by the first one that syncs. */
export const WINDOW_SPACE_PREFIX = 'space:window-';

/** Is this the group of a window made by dragging a tab out? */
export function isWindowSpace(id: string | null | undefined): boolean {
  return !!id && id.startsWith(WINDOW_SPACE_PREFIX);
}

export const SHOW_PANE_EVENT = 'topics:show-pane';
export const TEAR_OFF_EVENT = 'topics:tear-off';
/** A row clicked in this window for a tab that can be in any. */
export const GO_TO_PANE_EVENT = 'topics:go-to-pane';

export interface ShowPaneDetail {
  paneId: string;
  adopt?: boolean;
  /** The tab itself, when the other window has no way to know it. */
  pane?: Pane | null;
}
export interface TearOffDetail { paneIds: string[]; at?: { x: number; y: number } }

/** Ask this window to move these tabs into a new one. `false` anywhere but on
 *  the Mac app, where the caller keeps its own pop-out. */
export function requestTearOff(paneIds: string[]): boolean {
  if (!isTauriMac || paneIds.length === 0) return false;
  return !window.dispatchEvent(new CustomEvent<TearOffDetail>(TEAR_OFF_EVENT, { detail: { paneIds }, cancelable: true }));
}
