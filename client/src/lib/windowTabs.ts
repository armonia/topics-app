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
import type { Pane, PaneType, SpaceMeta } from '../state/pane/types';
import { resolvePaneSpace } from '../state/pane/reducers/spaces';
import { usePaneStore } from '../state/pane/store';
import { generateUUID } from '../utils/uuid';
import { prefersReducedMotion } from './reducedMotion';
import { isTauri, isTauriMac } from './shell/index';
import { beginNativeViewMovesToAnotherWindow } from './shell/nativeBrowserViews';
import { tauriInvoke } from './shell/tauri';

/** In the ID and not in a new field: the id crosses every older client's
 *  whitelist, a new field would be erased by the first one that syncs. */
const WINDOW_SPACE_PREFIX = 'space:window-';

export function createWindowSpaceId(): string {
  return `${WINDOW_SPACE_PREFIX}${generateUUID()}`;
}

/** Is this the group of a window made by dragging a tab out? */
export function isWindowSpace(id: string | null | undefined): boolean {
  return !!id && id.startsWith(WINDOW_SPACE_PREFIX);
}

/** A restart opens this many windows, the last ones used: each is a whole app in
 *  memory, 94 to 135 MB. */
const REOPENED_WINDOWS = 4;

export interface SavedFrame {
  x: number;
  y: number;
  w: number;
  h: number;
  /** When it last had the focus, in ms. Missing from an older shell. */
  used?: number;
}

/** Which windows open again, the last used first, and which ones stay closed. */
export function splitSaved(saved: [string, SavedFrame][]): { reopen: [string, SavedFrame][]; closed: string[] } {
  const byUse = [...saved].sort(([, a], [, b]) => (b.used ?? 0) - (a.used ?? 0));
  return { reopen: byUse.slice(0, REOPENED_WINDOWS), closed: byUse.slice(REOPENED_WINDOWS).map(([space]) => space) };
}

let saved: Promise<Record<string, SavedFrame> | null> | null = null;
let shellMovesTabs = false;

/**
 * The windows of the last stop, `null` from an app that does not know them. The
 * page updates by itself and the app does not, so this is also how the page
 * learns, once and here only, whether the app has the window commands.
 */
export function savedWindows(): Promise<Record<string, SavedFrame> | null> {
  saved ??= !isTauri ? Promise.resolve(null) : tauriInvoke<Record<string, SavedFrame> | null>('window_spaces_saved')
    .then((answer) => {
      shellMovesTabs = typeof answer === 'object' && answer !== null;
      return shellMovesTabs ? answer : null;
    })
    .catch(() => null);
  return saved;
}

/** Can the app follow a tab from one window to another? */
export const canMoveTabs = () => shellMovesTabs;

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

/** What the shell needs to show the way back: when the person asked (ms since
 *  1970), and whether it was the last tab, so that its window goes with it. */
export interface FlightAsked { pressed: number; last: boolean }

export const SHOW_PANE_EVENT = 'topics:show-pane';
const TEAR_OFF_EVENT = 'topics:tear-off';
/** A row clicked in this window for a tab that can be in any. */
export const GO_TO_PANE_EVENT = 'topics:go-to-pane';
/** `inProject`: the tab lives inside this project, which knows it and nobody else does. */
export interface GoToPaneDetail { paneId: string; inProject?: string }

/** A tab to open in a project that the other window has. It travels in the place of
 *  a tab: an app that knows `window_show_pane` passes it on as it is. */
/** `showPane`: not one to open, one the project already has, to put in front. */
export interface ProjectRequest { inProject: string; type: PaneType; subType?: string; showPane?: string }

export interface ShowPaneDetail {
  paneId: string;
  adopt?: boolean;
  /** The tab itself, when the other window has no way to know it. */
  pane?: Pane | ProjectRequest | null;
  /** The shell is showing the way from the window it comes from (WINDOW-10). */
  flight?: number | null;
}
export interface TearOffDetail { paneIds: string[]; at?: { x: number; y: number } }

/** The row just dragged or clicked keeps the keyboard focus, and with it its
 *  closing circle, which covers the "in another window" mark. The tab is gone
 *  from here, and so is the reason to hold the focus. */
export function letGoOfRow(): void {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

/** Bring `label` to the front with `paneId` in view. `false`: no such window here.
 *  `flight`: show the way there; an app that cannot takes no notice. */
export async function showPaneInWindow(label: string, paneId: string, adopt = false, data: Pane | ProjectRequest | null = null, flight: FlightAsked | null = null): Promise<boolean> {
  if (!isTauri || !label) return false;
  try {
    const knows = !!(await savedWindows());
    if (!knows && adopt) return false;
    const shown = (await (knows
      ? tauriInvoke<boolean>('window_show_pane', { label, pane: paneId, adopt, data, ...(flight ? { flight } : {}) })
      : tauriInvoke<boolean>('window_focus_label', { label }))) === true;
    if (shown) letGoOfRow();
    return shown;
  } catch {
    return false;
  }
}

/** Ask this window to move these tabs into a new one. `false` anywhere but on a
 *  Mac app that can: the caller keeps its own pop-out. */
export function requestTearOff(paneIds: string[]): boolean {
  if (!isTauriMac || !shellMovesTabs || paneIds.length === 0) return false;
  return !window.dispatchEvent(new CustomEvent<TearOffDetail>(TEAR_OFF_EVENT, { detail: { paneIds }, cancelable: true }));
}

export function onTearOffRequest(handle: (detail: TearOffDetail) => void): () => void {
  const listener = (e: Event) => {
    // Answered: `requestTearOff` reads it, so a window with no handler falls back.
    e.preventDefault();
    handle((e as CustomEvent<TearOffDetail>).detail);
  };
  window.addEventListener(TEAR_OFF_EVENT, listener);
  return () => window.removeEventListener(TEAR_OFF_EVENT, listener);
}

/** A tab of a torn-off window goes back to the main one. */
export function reattachPane(paneId: string): void {
  const pressed = Date.now();
  const { panes, spaces, groups } = usePaneStore.getState();
  const here = resolvePaneSpace(panes[paneId], spaces);
  const last = (groups['group:default']?.paneIds ?? []).every((id) => id === paneId || resolvePaneSpace(panes[id], spaces) !== here);
  beginNativeViewMovesToAnotherWindow();
  void showPaneInWindow('main', paneId, true, null, prefersReducedMotion() ? null : { pressed, last }).then((shown) => {
    if (shown) return;
    // The main window cannot be asked: the tab goes back through the shared store.
    usePaneStore.getState().dispatch({ type: 'UPDATE_PANE', payload: { id: paneId, updates: { spaceId: undefined } } });
    void tauriInvoke('window_focus_label', { label: 'main' }).catch(() => {});
  });
}
