/**
 * Back and forward between tabs (NAV-TRAIL-01): the places this window showed,
 * in order, and where in that list it is now. As a browser's history, with one
 * difference: a place can be gone. A closed tab, or one taken to another
 * window, stays in the list and is stepped over, so reopening it gives it back.
 */

/** A tab of the row, or a tab inside a project's window; on a board, the card
 *  it has open too. */
export interface Place {
  paneId: string;
  inner?: string;
  card?: string;
}
export interface Trail {
  places: readonly Place[];
  at: number;
  /** The current place came with a change of tab in the row: a project just
   *  opened, whose own tab may be about to change. */
  arriving?: boolean;
}
export type TrailWay = 'back' | 'forward';

export const EMPTY_TRAIL: Trail = { places: [], at: -1 };
const PLACES_MAX = 50;
/** Opening a project shows for a moment the tab it was left on, and only then
 *  the one that was asked for: that moment is not a place one has been to. */
const PASSING_MS = 400;

const tabKey = (p: Place): string => (p.inner ? `${p.paneId}\n${p.inner}` : p.paneId);
export const placeKey = (p: Place): string => (p.card ? `${tabKey(p)}\ncard:${p.card}` : tabKey(p));
export const samePlace = (a: Place | undefined, b: Place | undefined): boolean => !!a && !!b && placeKey(a) === placeKey(b);

/** The card in front was closed by hand. That is the same step back would have
 *  made: to the board it was opened from, with the card still ahead. A card a
 *  link opened has no board before it, and the board takes its place. */
function closeCard(trail: Trail, board: Place): Trail {
  let first = trail.at;
  while (first > 0 && trail.places[first - 1].card && tabKey(trail.places[first - 1]) === tabKey(board)) first--;
  if (samePlace(trail.places[first - 1], board)) return { places: trail.places, at: first - 1 };
  return { places: [...trail.places.slice(0, first), board, ...trail.places.slice(trail.at + 1)], at: first };
}

/** `sinceLast`: how long the current place has been on screen, in ms. */
export function visit(trail: Trail, place: Place, sinceLast = Infinity): Trail {
  const here = trail.places[trail.at];
  if (samePlace(here, place)) return trail;
  const sameTab = !!here && tabKey(here) === tabKey(place);
  if (sameTab && here.card && !place.card) return closeCard(trail, place);
  // A card is always chosen, however soon after its board came in front.
  const passing = !!here && !sameTab && here.paneId === place.paneId
    && (!here.inner || (!!trail.arriving && sinceLast < PASSING_MS));
  const before = trail.places.slice(0, passing ? trail.at : trail.at + 1);
  // What it passed through may have hidden that this is where it already was.
  const places = samePlace(before[before.length - 1], place) ? before : [...before, place].slice(-PLACES_MAX);
  return { places, at: places.length - 1, arriving: !!here && here.paneId !== place.paneId };
}

/** The places reachable that way, the nearest first, each once. */
export function reachable(trail: Trail, way: TrailWay, isOpen: (p: Place) => boolean): { place: Place; at: number }[] {
  const step = way === 'back' ? -1 : 1;
  const here = trail.places[trail.at];
  const seen = new Set(here ? [placeKey(here)] : []);
  const out: { place: Place; at: number }[] = [];
  for (let i = trail.at + step; i >= 0 && i < trail.places.length; i += step) {
    const place = trail.places[i];
    if (seen.has(placeKey(place)) || !isOpen(place)) continue;
    seen.add(placeKey(place));
    out.push({ place, at: i });
  }
  return out;
}

/** The tab took another id (a draft that became a chat): it is the same tab. */
export function renamePane(trail: Trail, from: string, to: string): Trail {
  if (!trail.places.some((p) => p.paneId === from || p.inner === from)) return trail;
  return {
    ...trail,
    places: trail.places.map((p) => (p.paneId === from ? { ...p, paneId: to } : p.inner === from ? { ...p, inner: to } : p)),
  };
}

export function parseTrail(raw: string | null): Trail {
  try {
    const t = JSON.parse(raw ?? '') as Trail;
    const ok = Array.isArray(t.places) && t.places.every((p) => typeof p?.paneId === 'string') && Number.isInteger(t.at) && t.at >= -1 && t.at < t.places.length;
    return ok ? t : EMPTY_TRAIL;
  } catch {
    return EMPTY_TRAIL;
  }
}
