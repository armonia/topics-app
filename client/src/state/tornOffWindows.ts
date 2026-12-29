/**
 * Is the window of a torn-off tab open in THIS app? (WINDOW-03)
 *
 * The group of a torn-off tab is in the shared store, its window is not: a phone,
 * a browser tab and another Mac know the group and have no such window. There the
 * tab counts as one of the main group, or it would be drawn nowhere.
 */
import { create } from 'zustand';
import { resolvePaneSpace } from './pane/reducers/spaces';
import { usePaneStore } from './pane/store';
import { DEFAULT_SPACE_ID } from './pane/types';
import { spaceWindowsNow, useWindowPresenceStore } from './windowPresence';
import { isTauri } from '../lib/shell/index';
import { isSpaceClaimedLocally } from '../lib/popOutSpace';
import { spaceWindowId } from '../lib/windowRole';
import { isWindowSpace, savedWindows } from '../lib/windowTabs';

interface TornOffWindows {
  /** An app without the window commands opens none of these windows. */
  olderShell: boolean;
  /** After a start: the windows to open again have been asked for. */
  settled: boolean;
  known: ReadonlyMap<string, Known>;
}

/** `coming`: this page asked for it. `silent`: clicked, and it had said nothing yet.
 *  `refused`: clicked, and this app has no such window: it is on another computer. */
type Known = 'coming' | 'silent' | 'refused';

const useStore = create<TornOffWindows>(() => ({ olderShell: false, settled: false, known: new Map() }));

const note = (spaceId: string, what: Known) =>
  useStore.setState((s) => ({ known: new Map(s.known).set(spaceId, what) }));

/** Its window is on its way: until it says so itself, the tab is not drawn here. */
export const expectWindow = (spaceId: string) => note(spaceId, 'coming');
/** Nobody answers for it: the tab is shown where the person clicked. */
export const giveUpWindow = (spaceId: string) => note(spaceId, spaceWindowsNow().has(spaceId) ? 'refused' : 'silent');
export const windowsSettled = () => useStore.setState({ settled: true });

/** Asks the shell, once, what it can do. */
export async function learnShell(): Promise<void> {
  if (isTauri && !(await savedWindows())) useStore.setState({ olderShell: true });
}

function isWindowHere(spaceId: string): boolean {
  if (!isTauri) return false;
  const { olderShell, settled, known } = useStore.getState();
  const what = known.get(spaceId);
  if (what === 'refused') return false;
  if (spaceWindowsNow().has(spaceId)) return true;
  return !olderShell && (what ? what === 'coming' : !settled);
}

/** The group a tab is drawn in by this window. */
export function shownSpace(spaceId: string): string {
  return !isWindowSpace(spaceId) || spaceId === spaceWindowId() || isWindowHere(spaceId) ? spaceId : DEFAULT_SPACE_ID;
}

/**
 * Is this open tab drawn by another window, out of reach of the focus of this
 * one? Asking the window of a project for something is then asking nobody here:
 * the request would wait for a window this page never mounts.
 */
export function isDrawnElsewhere(paneId: string): boolean {
  const s = usePaneStore.getState();
  if (!s.groups['group:default']?.paneIds.includes(paneId)) return false;
  const space = shownSpace(resolvePaneSpace(s.panes[paneId], s.spaces));
  const own = spaceWindowId();
  if (own) return space !== own;
  return isWindowSpace(space) || (spaceWindowsNow().has(space) && !isSpaceClaimedLocally(space));
}

/** Draw again when the answer of `shownSpace` can have changed. */
export function useShownSpace(): typeof shownSpace {
  useStore();
  useWindowPresenceStore((s) => s.windows);
  return shownSpace;
}
