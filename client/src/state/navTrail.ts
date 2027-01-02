/**
 * This window's back and forward (NAV-TRAIL-01): the list of `lib/navTrail`,
 * and one answer to «go back» for the arrows, the keys and the phone's title.
 *
 * A web page comes first: while the tab in front has pages of its own to go to,
 * that is what goes back, and only then the tab one was in before.
 *
 * In `sessionStorage`: a reload of the window finds it, another window has its
 * own.
 */
import { create } from 'zustand';
import type { Pane } from '../types';
import { EMPTY_TRAIL, parseTrail, placeKey, reachable, renamePane, samePlace, visit, type TrailWay, type Place, type Trail } from '../lib/navTrail';
import { hostedFrameHas } from '../components/Browser/hostedIframe';
import { getBrowserPaneChrome, useBrowserPaneChrome } from './browserPaneChrome';
import { getBrowserContextFromPaneId, isBrowserPaneId } from './pane/adapters';
import { getPaneBack, usePaneBack } from './paneBack';

const KEY = 'nav-trail';
/** How long a jump may take to land, a project still to be drawn included. */
const LANDING_MS = 3000;

export interface PlaceLabel { type: Pane['type']; name: string }
/** What only the app knows: which tabs are here now, how to show one, its name. */
interface NavApp {
  isOpen: (p: Place) => boolean;
  show: (p: Place) => void;
  describe: (p: Place) => PlaceLabel;
}

const nowhere: NavApp = { isOpen: () => false, show: () => {}, describe: () => ({ type: 'chat', name: '' }) };

function restored(): Trail {
  try { return parseTrail(sessionStorage.getItem(KEY)); } catch { return EMPTY_TRAIL; }
}

const useNavStore = create<{ trail: Trail; app: NavApp }>(() => ({ trail: restored(), app: nowhere }));

let since = 0;
let jump: { to: Place; at: number } | null = null;

function setTrail(trail: Trail): void {
  if (trail === useNavStore.getState().trail) return;
  useNavStore.setState({ trail });
  try { sessionStorage.setItem(KEY, JSON.stringify(trail)); } catch { /* storage denied: it lasts until a reload */ }
}

export function provideNavApp(app: NavApp): void {
  useNavStore.setState({ app });
}

/** The tab in front changed. */
export function noteVisit(place: Place): void {
  const now = Date.now();
  if (jump) {
    const landed = samePlace(jump.to, place);
    // On its way: the project is in front, its tab not yet; the board, its card not yet.
    const onTheWay = !landed && jump.to.paneId === place.paneId && now - jump.at < LANDING_MS;
    if (landed) jump = null;
    if (landed || onTheWay) { since = now; return; }
    jump = null;
  }
  setTrail(visit(useNavStore.getState().trail, place, now - since));
  since = now;
}

export function noteRename(from: string, to: string): void {
  setTrail(renamePane(useNavStore.getState().trail, from, to));
}

export function goToPlace(at: number): void {
  const { trail, app } = useNavStore.getState();
  const place = trail.places[at];
  if (!place) return;
  jump = { to: place, at: Date.now() };
  setTrail({ places: trail.places, at });
  app.show(place);
}

const frontPane = (trail: Trail): string | undefined => {
  const here = trail.places[trail.at];
  return here?.inner ?? here?.paneId;
};

/** The page in front has somewhere to go that way. A page that has not said
 *  counts as no: it would keep the keys for ever and give nothing back. */
function pageCan(paneId: string | undefined, way: TrailWay): boolean {
  if (way === 'back' && getPaneBack(paneId)) return true;
  if (!paneId || !isBrowserPaneId(paneId)) return false;
  const chrome = getBrowserPaneChrome(paneId);
  if (!chrome) return false;
  if (hostedFrameHas(getBrowserContextFromPaneId(paneId) ?? '', way)) return true;
  return !!chrome.historyKnown && (way === 'back' ? chrome.canGoBack : chrome.canGoForward);
}

export function go(way: TrailWay): boolean {
  const { trail, app } = useNavStore.getState();
  const front = frontPane(trail);
  if (front && pageCan(front, way)) {
    const page = way === 'back' ? getPaneBack(front) : undefined;
    if (page) page.back();
    else getBrowserPaneChrome(front)?.commands[way]?.();
    return true;
  }
  const next = reachable(trail, way, app.isOpen)[0];
  if (next) goToPlace(next.at);
  return !!next;
}

export interface NavPlace extends PlaceLabel { key: string; at: number }

/** One arrow: whether it goes anywhere, and the places it can go to. */
export function useNavArrow(way: TrailWay): { enabled: boolean; places: () => NavPlace[] } {
  const { trail, app } = useNavStore();
  const front = frontPane(trail);
  // Read again whenever the page in front says something new.
  useBrowserPaneChrome(front && isBrowserPaneId(front) ? front : undefined);
  usePaneBack(front);
  const next = reachable(trail, way, app.isOpen);
  return {
    enabled: next.length > 0 || pageCan(front, way),
    places: () => next.map(({ place, at }) => ({ ...app.describe(place), key: placeKey(place), at })),
  };
}
